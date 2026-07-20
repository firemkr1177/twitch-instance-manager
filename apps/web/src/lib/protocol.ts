/** Mirrors apps/relay/src/types.ts. Keep the two in sync. */

export interface PublicAccount {
  id: string;
  twitchUserId: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  slot: number;
  status: "ok" | "needs_reauth";
}

export interface ChatMessage {
  id: string;
  chatterId: string;
  login: string;
  displayName: string;
  color: string | null;
  badges: string[];
  text: string;
  timestamp: number;
  selfAccountId?: string;
}

export interface StreamState {
  live: boolean;
  channel: string;
  title?: string;
  gameName?: string;
  viewerCount?: number;
  startedAt?: string;
  thumbnailUrl?: string;
}

export type ClientMessage =
  | { type: "select"; accountId: string }
  | { type: "send"; text: string; nonce?: string }
  | { type: "refresh" }
  | { type: "ping" };

export type ServerMessage =
  | { type: "ready"; accounts: PublicAccount[]; selectedId: string | null }
  | { type: "accounts"; accounts: PublicAccount[]; selectedId: string | null }
  | { type: "selected"; accountId: string }
  | { type: "chat"; message: ChatMessage }
  | { type: "stream"; state: StreamState }
  | { type: "sent"; ok: true; accountId: string; nonce?: string }
  | { type: "sendFailed"; accountId: string; reason: string; nonce?: string }
  | { type: "system"; level: "info" | "warn" | "error"; message: string }
  | { type: "pong" };
