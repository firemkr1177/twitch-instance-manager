import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { env } from "./env.js";
import { verifyRelayTicket } from "./crypto.js";
import { ReauthRequiredError, getValidAccessToken } from "./accounts.js";
import { TwitchError, sendChatMessage } from "./twitch.js";
import { ProfileSession, acquireSession, releaseSession } from "./session.js";
import type { ClientMessage, ServerMessage } from "./types.js";

const MAX_MESSAGE_LENGTH = 500;

const httpServer = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const origin = req.headers.origin;
  if (origin && !env.allowedOrigins.includes(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const ticket = url.searchParams.get("ticket");
  const channel = url.searchParams.get("channel");

  // Ticket travels in the query string because browsers cannot set headers on
  // a WebSocket handshake. It is single-purpose and expires in 60s.
  const verified = ticket ? verifyRelayTicket(ticket) : null;
  if (!verified || !channel) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    void handleConnection(ws, verified.profileId, channel);
  });
});

async function handleConnection(
  ws: WebSocket,
  profileId: string,
  channel: string,
): Promise<void> {
  const send = (message: ServerMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };

  // Selection is per-tab, not per-profile: two tabs can drive different
  // accounts against the same shared chat reader.
  let selectedAccountId: string | null = null;
  let session: ProfileSession;

  const boundListener = {
    onChat: (message: import("./types.js").ChatMessage) =>
      send({ type: "chat", message }),
    onStream: (state: import("./types.js").StreamState) =>
      send({ type: "stream", state }),
    onAccounts: (accounts: import("./types.js").PublicAccount[]) => {
      if (selectedAccountId && !accounts.some((a) => a.id === selectedAccountId)) {
        selectedAccountId = accounts[0]?.id ?? null;
      }
      send({ type: "accounts", accounts, selectedId: selectedAccountId });
    },
    onStatus: (level: "info" | "warn" | "error", message: string) =>
      send({ type: "system", level, message }),
  };

  try {
    session = await acquireSession(profileId, channel);
  } catch (error) {
    send({ type: "system", level: "error", message: (error as Error).message });
    ws.close();
    return;
  }

  session.addListener(boundListener);

  const accounts = session.publicAccounts;
  selectedAccountId = accounts.find((a) => a.status === "ok")?.id ?? accounts[0]?.id ?? null;
  send({ type: "ready", accounts, selectedId: selectedAccountId });
  send({ type: "stream", state: session.streamState });
  for (const message of session.backlog) send({ type: "chat", message });

  ws.on("message", (raw) => {
    let parsed: ClientMessage;
    try {
      parsed = JSON.parse(raw.toString()) as ClientMessage;
    } catch {
      return;
    }
    void handleClientMessage(parsed);
  });

  ws.on("close", () => releaseSession(session, boundListener));

  async function handleClientMessage(message: ClientMessage): Promise<void> {
    switch (message.type) {
      case "ping":
        send({ type: "pong" });
        return;

      case "refresh":
        await session.reloadAccounts();
        return;

      case "select": {
        const account = session.getAccount(message.accountId);
        if (!account) {
          send({ type: "system", level: "warn", message: "Unknown account" });
          return;
        }
        selectedAccountId = account.id;
        send({ type: "selected", accountId: account.id });
        return;
      }

      case "send": {
        const text = message.text.trim();
        if (!text) return;
        if (text.length > MAX_MESSAGE_LENGTH) {
          send({
            type: "sendFailed",
            accountId: selectedAccountId ?? "",
            reason: `Message exceeds ${MAX_MESSAGE_LENGTH} characters`,
            nonce: message.nonce,
          });
          return;
        }
        if (!selectedAccountId) {
          send({
            type: "sendFailed",
            accountId: "",
            reason: "No account selected",
            nonce: message.nonce,
          });
          return;
        }

        const account = session.getAccount(selectedAccountId);
        if (!account || !session.broadcasterId) {
          send({
            type: "sendFailed",
            accountId: selectedAccountId,
            reason: "Account or channel unavailable",
            nonce: message.nonce,
          });
          return;
        }

        if (!session.checkRateLimit(account.id)) {
          send({
            type: "sendFailed",
            accountId: account.id,
            reason: "Rate limit reached for this account — wait a few seconds",
            nonce: message.nonce,
          });
          return;
        }

        try {
          const token = await getValidAccessToken(account);
          const result = await sendChatMessage({
            userToken: token,
            broadcasterId: session.broadcasterId,
            senderId: account.twitch_user_id,
            message: text,
          });

          if (result.isSent) {
            send({ type: "sent", ok: true, accountId: account.id, nonce: message.nonce });
          } else {
            send({
              type: "sendFailed",
              accountId: account.id,
              reason: result.dropReason ?? "Twitch dropped the message",
              nonce: message.nonce,
            });
          }
        } catch (error) {
          let reason = (error as Error).message;
          if (error instanceof ReauthRequiredError) {
            reason = `${account.login} needs to be reconnected`;
            await session.reloadAccounts();
          } else if (error instanceof TwitchError && error.status === 401) {
            reason = "Twitch rejected the token — reconnect this account";
          }
          send({
            type: "sendFailed",
            accountId: account.id,
            reason,
            nonce: message.nonce,
          });
        }
        return;
      }

      case "watch":
        // Channel is fixed per connection; the client reconnects to change it.
        send({
          type: "system",
          level: "info",
          message: "Reconnect to switch channels",
        });
        return;
    }
  }
}

httpServer.listen(env.port, () => {
  console.log(`[relay] listening on :${env.port}`);
  console.log(`[relay] accepting origins: ${env.allowedOrigins.join(", ")}`);
});
