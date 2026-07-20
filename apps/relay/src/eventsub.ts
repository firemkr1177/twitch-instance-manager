import WebSocket from "ws";
import { subscribeChatMessages } from "./twitch.js";
import type { ChatMessage } from "./types.js";

const EVENTSUB_URL = "wss://eventsub.wss.twitch.tv/ws";

interface Envelope {
  metadata: { message_type: string; subscription_type?: string };
  payload: {
    session?: { id: string; reconnect_url?: string; keepalive_timeout_seconds?: number };
    event?: ChatMessageEvent;
    subscription?: { type: string };
  };
}

interface ChatMessageEvent {
  message_id: string;
  chatter_user_id: string;
  chatter_user_login: string;
  chatter_user_name: string;
  color: string;
  badges: Array<{ set_id: string; id: string }>;
  message: { text: string };
}

export interface EventSubOptions {
  broadcasterId: string;
  /** Reader account: whose token authorises the chat-read subscription. */
  readerUserId: string;
  getReaderToken: () => Promise<string>;
  onMessage: (message: ChatMessage) => void;
  onStatus: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * One EventSub socket reads the channel's chat for the whole profile. Every
 * connected account sees identical chat, so opening 12 sockets would only
 * multiply rate-limit pressure for no extra data.
 */
export class EventSubClient {
  private socket: WebSocket | null = null;
  private closed = false;
  private reconnectAttempts = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private keepaliveSeconds = 10;

  constructor(private readonly options: EventSubOptions) {}

  start(): void {
    this.closed = false;
    this.connect(EVENTSUB_URL);
  }

  stop(): void {
    this.closed = true;
    this.clearKeepalive();
    this.socket?.close();
    this.socket = null;
  }

  private clearKeepalive(): void {
    if (this.keepaliveTimer) {
      clearTimeout(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  /** Twitch guarantees traffic within keepalive_timeout; silence means dead. */
  private armKeepalive(): void {
    this.clearKeepalive();
    this.keepaliveTimer = setTimeout(
      () => {
        this.options.onStatus("warn", "Chat connection stalled, reconnecting");
        this.socket?.terminate();
      },
      (this.keepaliveSeconds + 5) * 1000,
    );
  }

  private connect(url: string, isReconnect = false): void {
    const socket = new WebSocket(url);
    this.socket = socket;

    socket.on("message", (raw) => {
      this.armKeepalive();
      let envelope: Envelope;
      try {
        envelope = JSON.parse(raw.toString()) as Envelope;
      } catch {
        return;
      }
      void this.handle(envelope, isReconnect);
    });

    socket.on("error", (error) => {
      this.options.onStatus("warn", `Chat socket error: ${error.message}`);
    });

    socket.on("close", () => {
      this.clearKeepalive();
      if (this.closed || this.socket !== socket) return;
      // Full jitter exponential backoff, capped at 30s.
      const base = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts++);
      const delay = Math.random() * base;
      setTimeout(() => {
        if (!this.closed) this.connect(EVENTSUB_URL);
      }, delay);
    });
  }

  private async handle(envelope: Envelope, isReconnect: boolean): Promise<void> {
    const { message_type: type } = envelope.metadata;

    if (type === "session_welcome") {
      const session = envelope.payload.session;
      if (!session) return;
      this.keepaliveSeconds = session.keepalive_timeout_seconds ?? 10;
      this.armKeepalive();
      this.reconnectAttempts = 0;

      // A reconnect session carries the old subscriptions across; re-subscribing
      // would create a duplicate and double every message.
      if (isReconnect) {
        this.options.onStatus("info", "Chat reconnected");
        return;
      }

      try {
        await subscribeChatMessages({
          userToken: await this.options.getReaderToken(),
          sessionId: session.id,
          broadcasterId: this.options.broadcasterId,
          userId: this.options.readerUserId,
        });
        this.options.onStatus("info", "Chat connected");
      } catch (error) {
        this.options.onStatus(
          "error",
          `Could not subscribe to chat: ${(error as Error).message}`,
        );
      }
      return;
    }

    if (type === "session_reconnect") {
      const url = envelope.payload.session?.reconnect_url;
      if (!url) return;
      const old = this.socket;
      this.connect(url, true);
      // Twitch keeps the old socket alive briefly; drop it once the new one is up.
      setTimeout(() => old?.close(), 5_000);
      return;
    }

    if (type === "notification") {
      const event = envelope.payload.event;
      if (!event || envelope.metadata.subscription_type !== "channel.chat.message") {
        return;
      }
      this.options.onMessage({
        id: event.message_id,
        chatterId: event.chatter_user_id,
        login: event.chatter_user_login,
        displayName: event.chatter_user_name,
        color: event.color || null,
        badges: (event.badges ?? []).map((badge) => badge.set_id),
        text: event.message.text,
        timestamp: Date.now(),
      });
      return;
    }

    if (type === "revocation") {
      this.options.onStatus(
        "error",
        "Twitch revoked the chat subscription — reconnect the reader account",
      );
    }
  }
}
