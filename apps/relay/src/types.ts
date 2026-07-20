/** Row shape as stored in Supabase, including encrypted token material. */
export interface AccountRow {
  id: string;
  profile_id: string;
  twitch_user_id: string;
  login: string;
  display_name: string;
  avatar_url: string | null;
  slot: number;
  access_token_enc: string;
  refresh_token_enc: string;
  scopes: string[];
  expires_at: string;
  status: "ok" | "needs_reauth";
}

/** Everything the browser is allowed to see about an account. No tokens. */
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
  /** Set when the message came from one of this profile's own accounts. */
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

// --- Wire protocol ---------------------------------------------------------

export type ClientMessage =
  | { type: "watch"; channel: string }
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
