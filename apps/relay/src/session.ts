import { EventSubClient } from "./eventsub.js";
import { getValidAccessToken, loadAccounts, toPublic } from "./accounts.js";
import { getStream, getUserByLogin } from "./twitch.js";
import type { AccountRow, ChatMessage, PublicAccount, StreamState } from "./types.js";

const STREAM_POLL_MS = 30_000;
/** Twitch allows 20 messages per 30s per channel for a non-mod account. */
const SEND_LIMIT = 18;
const SEND_WINDOW_MS = 30_000;

type Listener = {
  onChat: (message: ChatMessage) => void;
  onStream: (state: StreamState) => void;
  onAccounts: (accounts: PublicAccount[]) => void;
  onStatus: (level: "info" | "warn" | "error", message: string) => void;
};

/**
 * All state shared by every browser tab of one profile watching one channel:
 * the account roster, a single chat reader, and stream status polling.
 * Which account is *selected* is deliberately not here — that is per-tab.
 */
export class ProfileSession {
  private readonly listeners = new Set<Listener>();
  private accounts: AccountRow[] = [];
  private eventSub: EventSubClient | null = null;
  private streamTimer: NodeJS.Timeout | null = null;
  private teardownTimer: NodeJS.Timeout | null = null;
  private sendTimestamps = new Map<string, number[]>();

  broadcasterId: string | null = null;
  streamState: StreamState;
  /** Last 200 messages, replayed to tabs that join late. */
  readonly backlog: ChatMessage[] = [];

  constructor(
    readonly profileId: string,
    readonly channel: string,
  ) {
    this.streamState = { live: false, channel };
  }

  get publicAccounts(): PublicAccount[] {
    return this.accounts.map(toPublic);
  }

  addListener(listener: Listener): void {
    this.listeners.add(listener);
    if (this.teardownTimer) {
      clearTimeout(this.teardownTimer);
      this.teardownTimer = null;
    }
  }

  /**
   * Grace period before teardown so a page refresh doesn't drop and rebuild
   * the EventSub subscription (which would gap the chat).
   */
  removeListener(listener: Listener, onIdle: () => void): void {
    this.listeners.delete(listener);
    if (this.listeners.size > 0) return;
    this.teardownTimer = setTimeout(() => {
      this.stop();
      onIdle();
    }, 60_000);
  }

  private emit<K extends keyof Listener>(
    event: K,
    ...args: Parameters<Listener[K]>
  ): void {
    for (const listener of this.listeners) {
      (listener[event] as (...a: unknown[]) => void)(...args);
    }
  }

  async start(): Promise<void> {
    await this.reloadAccounts();

    const broadcaster = await getUserByLogin(this.channel);
    if (!broadcaster) {
      this.emit("onStatus", "error", `Channel "${this.channel}" does not exist`);
      return;
    }
    this.broadcasterId = broadcaster.id;

    await this.pollStream();
    this.streamTimer = setInterval(() => void this.pollStream(), STREAM_POLL_MS);

    this.startChatReader();
  }

  stop(): void {
    this.eventSub?.stop();
    this.eventSub = null;
    if (this.streamTimer) clearInterval(this.streamTimer);
    this.streamTimer = null;
  }

  async reloadAccounts(): Promise<void> {
    this.accounts = await loadAccounts(this.profileId);
    this.emit("onAccounts", this.publicAccounts);
  }

  getAccount(accountId: string): AccountRow | undefined {
    return this.accounts.find((account) => account.id === accountId);
  }

  /** Lowest-slot healthy account; it authorises the chat-read subscription. */
  private readerAccount(): AccountRow | undefined {
    return this.accounts.find((account) => account.status === "ok");
  }

  private startChatReader(): void {
    const reader = this.readerAccount();
    if (!reader || !this.broadcasterId) {
      this.emit(
        "onStatus",
        "warn",
        "Connect at least one Twitch account to read chat",
      );
      return;
    }

    this.eventSub?.stop();
    this.eventSub = new EventSubClient({
      broadcasterId: this.broadcasterId,
      readerUserId: reader.twitch_user_id,
      getReaderToken: async () => {
        const current = this.getAccount(reader.id) ?? reader;
        return getValidAccessToken(current);
      },
      onMessage: (message) => {
        const own = this.accounts.find(
          (account) => account.twitch_user_id === message.chatterId,
        );
        const enriched = own ? { ...message, selfAccountId: own.id } : message;
        this.backlog.push(enriched);
        if (this.backlog.length > 200) this.backlog.shift();
        this.emit("onChat", enriched);
      },
      onStatus: (level, message) => this.emit("onStatus", level, message),
    });
    this.eventSub.start();
  }

  private async pollStream(): Promise<void> {
    if (!this.broadcasterId) return;
    try {
      const stream = await getStream(this.broadcasterId);
      const next: StreamState = stream
        ? {
            live: true,
            channel: this.channel,
            title: stream.title,
            gameName: stream.game_name,
            viewerCount: stream.viewer_count,
            startedAt: stream.started_at,
            thumbnailUrl: stream.thumbnail_url,
          }
        : { live: false, channel: this.channel };

      const changed =
        next.live !== this.streamState.live ||
        next.title !== this.streamState.title ||
        next.viewerCount !== this.streamState.viewerCount;

      this.streamState = next;
      if (changed) this.emit("onStream", next);
    } catch (error) {
      this.emit("onStatus", "warn", `Stream status check failed: ${(error as Error).message}`);
    }
  }

  /** Sliding-window check so we fail locally instead of eating a Twitch 429. */
  checkRateLimit(accountId: string): boolean {
    const now = Date.now();
    const recent = (this.sendTimestamps.get(accountId) ?? []).filter(
      (stamp) => now - stamp < SEND_WINDOW_MS,
    );
    if (recent.length >= SEND_LIMIT) {
      this.sendTimestamps.set(accountId, recent);
      return false;
    }
    recent.push(now);
    this.sendTimestamps.set(accountId, recent);
    return true;
  }
}

// --- Registry --------------------------------------------------------------

const sessions = new Map<string, ProfileSession>();

const keyFor = (profileId: string, channel: string) =>
  `${profileId}:${channel.toLowerCase()}`;

export async function acquireSession(
  profileId: string,
  channel: string,
): Promise<ProfileSession> {
  const key = keyFor(profileId, channel);
  const existing = sessions.get(key);
  if (existing) return existing;

  const session = new ProfileSession(profileId, channel.toLowerCase());
  sessions.set(key, session);
  try {
    await session.start();
  } catch (error) {
    sessions.delete(key);
    throw error;
  }
  return session;
}

export function releaseSession(session: ProfileSession, listener: Listener): void {
  session.removeListener(listener, () => {
    sessions.delete(keyFor(session.profileId, session.channel));
  });
}
