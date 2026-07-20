import { env } from "./env.js";

const HELIX = "https://api.twitch.tv/helix";
const OAUTH = "https://id.twitch.tv/oauth2";

export class TwitchError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "TwitchError";
  }
}

// --- App access token (client credentials) ---------------------------------
// Used for channel lookups and stream status so we never burn a user's token
// on data that isn't user-scoped.

let appToken: { value: string; expiresAt: number } | null = null;
let appTokenInFlight: Promise<string> | null = null;

export async function getAppToken(): Promise<string> {
  if (appToken && appToken.expiresAt > Date.now() + 60_000) return appToken.value;
  if (appTokenInFlight) return appTokenInFlight;

  appTokenInFlight = (async () => {
    const response = await fetch(`${OAUTH}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.twitchClientId,
        client_secret: env.twitchClientSecret,
        grant_type: "client_credentials",
      }),
    });
    const body = await response.text();
    if (!response.ok) {
      throw new TwitchError("Failed to obtain app access token", response.status, body);
    }
    const parsed = JSON.parse(body) as { access_token: string; expires_in: number };
    appToken = {
      value: parsed.access_token,
      expiresAt: Date.now() + parsed.expires_in * 1000,
    };
    return appToken.value;
  })().finally(() => {
    appTokenInFlight = null;
  });

  return appTokenInFlight;
}

// --- User token refresh ----------------------------------------------------

export interface RefreshedToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
}

/**
 * Twitch rotates the refresh token on every use, so the caller must persist
 * both values. A 400 here means the grant is dead and the user must re-auth.
 */
export async function refreshUserToken(refreshToken: string): Promise<RefreshedToken> {
  const response = await fetch(`${OAUTH}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.twitchClientId,
      client_secret: env.twitchClientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new TwitchError("Refresh token rejected", response.status, body);
  }
  const parsed = JSON.parse(body) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope?: string[];
  };
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAt: new Date(Date.now() + parsed.expires_in * 1000),
    scopes: parsed.scope ?? [],
  };
}

// --- Helix helpers ---------------------------------------------------------

async function helix<T>(
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${HELIX}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Client-Id": env.twitchClientId,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const body = await response.text();
  if (!response.ok) {
    throw new TwitchError(`Helix ${path} failed`, response.status, body);
  }
  return (body ? JSON.parse(body) : {}) as T;
}

export interface TwitchUser {
  id: string;
  login: string;
  display_name: string;
  profile_image_url: string;
}

export async function getUserByLogin(login: string): Promise<TwitchUser | null> {
  const token = await getAppToken();
  const data = await helix<{ data: TwitchUser[] }>(
    `/users?login=${encodeURIComponent(login)}`,
    token,
  );
  return data.data[0] ?? null;
}

export async function getUserByToken(userToken: string): Promise<TwitchUser> {
  const data = await helix<{ data: TwitchUser[] }>("/users", userToken);
  const user = data.data[0];
  if (!user) throw new TwitchError("Token resolved to no user", 404, "");
  return user;
}

export interface StreamInfo {
  title: string;
  game_name: string;
  viewer_count: number;
  started_at: string;
  thumbnail_url: string;
}

export async function getStream(broadcasterId: string): Promise<StreamInfo | null> {
  const token = await getAppToken();
  const data = await helix<{ data: StreamInfo[] }>(
    `/streams?user_id=${encodeURIComponent(broadcasterId)}`,
    token,
  );
  return data.data[0] ?? null;
}

/**
 * Send a chat message as `senderId`. Requires a user access token carrying
 * `user:write:chat` for that exact user — this is what makes per-account
 * sending possible at all; the chat iframe embed cannot do it.
 */
export async function sendChatMessage(args: {
  userToken: string;
  broadcasterId: string;
  senderId: string;
  message: string;
  replyParentMessageId?: string;
}): Promise<{ isSent: boolean; dropReason?: string }> {
  const data = await helix<{
    data: Array<{
      message_id: string;
      is_sent: boolean;
      drop_reason?: { code: string; message: string };
    }>;
  }>("/chat/messages", args.userToken, {
    method: "POST",
    body: JSON.stringify({
      broadcaster_id: args.broadcasterId,
      sender_id: args.senderId,
      message: args.message,
      ...(args.replyParentMessageId
        ? { reply_parent_message_id: args.replyParentMessageId }
        : {}),
    }),
  });

  const result = data.data[0];
  if (!result) return { isSent: false, dropReason: "Twitch returned no result" };
  return {
    isSent: result.is_sent,
    dropReason: result.drop_reason?.message ?? result.drop_reason?.code,
  };
}

export interface SubscribeArgs {
  userToken: string;
  sessionId: string;
  broadcasterId: string;
  userId: string;
}

/** Subscribe the reader account to `channel.chat.message` on a WS session. */
export async function subscribeChatMessages(args: SubscribeArgs): Promise<void> {
  await helix("/eventsub/subscriptions", args.userToken, {
    method: "POST",
    body: JSON.stringify({
      type: "channel.chat.message",
      version: "1",
      condition: {
        broadcaster_user_id: args.broadcasterId,
        user_id: args.userId,
      },
      transport: { method: "websocket", session_id: args.sessionId },
    }),
  });
}
