import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatRow, SendGate, SendResult } from "./views";
import { Store } from "./store";
import { KnowledgeBase } from "./knowledge";
import { Room, isQuestion, primaryConcept, type IntegrityEvent, type RoomMessage } from "./room";
import {
  driftMood,
  newMemory,
  newSessionMood,
  personaFor,
  remember,
  type Persona,
  type PersonaMemory,
  type SessionMood,
} from "./personas";
import { FileTailTranscript, StreamState } from "./stream";
import { ProfileLibrary, type ActiveProfile } from "./profiles";
import {
  assessRoom,
  buildBatch,
  deriveIntent,
  describeAvoidance,
  overLength,
  wasRerouted,
  NO_AVOIDANCE,
  type Avoidance,
  type MessagePlan,
  type PlanPersona,
  type RoomAssessment,
} from "./plan";
import { CandidateBuffer, type Candidate, type InvalidReason } from "./candidates";
import { buildBatchPrompt, parseBatch } from "./generation";
import { Metrics, percentile, styleOf } from "./metrics";
import { SessionRecorder } from "./recorder";
import { ReviewLink, type ReviewDecision, type ReviewItem } from "./review";
import type { BatchRequest, BatchResult } from "./providers/manager";
import type {
  AutoModeHistory,
  AutoModeMessage,
  BotDecision,
  BotStatus,
  CadenceMode,
  CadenceStatus,
  GenerationStatus,
  RoomDiagnostics,
  ReviewStatus,
} from "../shared/types";

/**
 * Why the send loop passed on a slot.
 *
 *   config    the operator's own settings say not to (auto mode off, too few chatters)
 *   platform  Twitch, the provider or the app itself is in the way
 *   account   no account may take this turn right now
 *   starved   there is nothing valid to send yet
 *   semantic  adaptive cadence chose silence. Never produced in strict mode.
 */
type HoldKind = "config" | "platform" | "account" | "starved" | "semantic";

interface Hold {
  reason: string;
  kind: HoldKind;
}
import { EMPTY_TOKENS } from "../shared/types";

/**
 * Auto mode.
 *
 * The application owns timing, account selection, eligibility, Twitch's
 * limits, the room, the stream, message identity, freshness, duplicates and
 * whether generation is warranted. The model owns one thing: turning a small
 * local plan into natural wording.
 *
 * Three loops, three clocks, three responsibilities. They share state but
 * never each other's timing:
 *
 *   room        scrape chat into the id-keyed room, verify our own echoes,
 *               refresh the derived view, prune the buffer. Cheap and local;
 *               it never calls the model. New lines drive it; a ~250 ms poll
 *               only exists because Twitch's DOM has no event to subscribe to.
 *   generation  when the buffer runs low, one model call turns several local
 *               plans into several candidates for several accounts. Triggered
 *               by room events and by the buffer draining, never by the clock
 *               the operator configured.
 *   send        the room's send clock. One valid candidate per configured
 *               interval, across the whole fleet. It never waits on the model
 *               and never waits on an ingest pass.
 *
 * The interval the operator sets belongs to the send loop alone. "Should we
 * speak at all" is a question for adaptive cadence only, asked in the send
 * loop; in strict cadence the room's semantics change *what* is generated
 * (see `Avoidance`), never whether the clock runs.
 *
 * The model is never asked whether the turn should exist.
 */

export interface BatchSource {
  generateBatch(request: BatchRequest): Promise<BatchResult>;
  isRateLimited(): boolean;
  holdReason?(): string | null;
  supportsSessions?(): boolean;
}

/** What the scheduler needs from the Twitch views. */
export interface ChatViews {
  readChat(limit: number): Promise<ChatRow[]>;
  sendGate(slot: number, waitMs?: number): Promise<SendGate>;
  injectMessage(slot: number, message: string, options?: { gateWaitMs?: number }): Promise<SendResult>;
  readStreamMeta?(channel: string): Promise<{ title: string | null; category: string | null; live: boolean | null; viewers: number | null } | null>;
  resetComposer?(slot: number): void;
}

/** Chatters only count towards the minimum while they are still talking. */
const ACTIVITY_WINDOW_MS = 5 * 60 * 1000;

/**
 * The room loop's floor. Twitch's chat DOM offers nothing to subscribe to, so
 * new lines are found by looking; this is how often we look, not how often
 * anything is recomputed. Everything downstream is driven by what the look
 * found. Never exposed as a setting.
 */
const ROOM_POLL_MS = 250;
/** How long the derived room view is trusted before it is recomputed. */
const ROOM_VIEW_TTL_MS = 500;
/** How often the buffer is re-judged when the room itself has not changed. */
const PRUNE_TTL_MS = 500;
/** The send loop's resolution when the next send is far away, and when it is close. */
const SEND_TICK_MAX_MS = 200;
const SEND_TICK_MIN_MS = 20;
/** The generation loop's safety heartbeat. Refills are normally event-driven. */
const GENERATION_TICK_MS = 300;

/**
 * How long the send loop waits before re-testing a hold. Starvation is
 * re-tested almost immediately — a candidate can land at any moment and the
 * cadence is already late — while a semantic hold in adaptive mode is a
 * decision, not a queue, and does not need re-deciding twice a second.
 */
const RETRY_MS = {
  starved: 40,
  account: 100,
  platform: 250,
  config: 500,
  semantic: 500,
};

/**
 * Twitch's own ceiling for an ordinary account is 20 messages in 30 seconds;
 * crossing it earns a global chat suspension. The budget sits under it.
 */
const SEND_BUDGET = 18;
const SEND_WINDOW_MS = 30_000;

/** How often stream metadata is re-read while auto mode runs. */
const META_REFRESH_MS = 60_000;
/** How long a cheap availability probe is trusted. */
const AVAILABILITY_TTL_MS = 3_000;
/** Slots probed together when they have no reading at all. */
const MAX_PARALLEL_PROBES = 12;
/** The dispatch path's composer wait: the probes already said the box is there. */
const DISPATCH_GATE_WAIT_MS = 1_500;
/** A slot that posted something other than its candidate sits out this long. */
const INTEGRITY_QUARANTINE_MS = 30_000;

/** Buffer policy. Measurable and configurable, not folklore. */
export const BUFFER_POLICY = {
  /** Refill when this many valid candidates or fewer remain. */
  refillDepth: 2,
  batchMin: 4,
  batchMax: 8,
  /** Wait at least this long between two model calls. */
  minGapMs: 400,
  /** Wait this long after a failed model call. */
  failureBackoffMs: 2_500,
  /** How far ahead a batch may reach: the time its candidates can stay fresh. */
  freshnessBudgetMs: 40_000,
};

/**
 * Review first. Every candidate waits on the Chat review page and only an
 * approved one reaches the send clock.
 */
export const REVIEW_POLICY = {
  /** Never more than this many on the page at once (the page refuses more too). */
  maxWaiting: 15,
  /** Write more once fewer than this many are waiting, so reviewers always have a choice. */
  keepReady: 4,
  /** How often the page is asked for decisions. */
  syncMs: 1_000,
  /** An approved message that cannot go out within this long is dropped. */
  approvedWindowMs: 20_000,
};

/** Session epoch policy for a persistent provider. */
export const EPOCH_POLICY = {
  /**
   * Reset the model conversation once it reads this many tokens per turn.
   * Every turn re-reads the whole conversation at the cache-read rate, so the
   * average context is half this figure; at 24k that is about thirty turns,
   * roughly 150 sends, four minutes at a 1–2 s cadence.
   */
  contextTokenLimit: 24_000,
  /** Or after this many turns, whichever comes first. */
  turnLimit: 40,
  /** Recent lines a fresh epoch opens with. */
  snapshotLines: 14,
  /** Most lines one delta carries; older ones are summarised as a count. */
  deltaLines: 40,
};

const DECISION_LOG_LIMIT = 20;
/**
 * How many landed messages the session history keeps.
 *
 * At the fastest cadence the operator can set this is roughly twenty minutes
 * of chat, which is what the panel is for; the oldest fall off rather than
 * letting a long session grow without bound.
 */
const SEND_HISTORY_LIMIT = 500;
const DEBUG = process.env.CHATTER_DEBUG === "1";

/** Matches emoji so their use can be controlled locally. */
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu;
/** One emoji together with the variation selector that often follows it. */
const EMOJI_SEQUENCE = /\p{Extended_Pictographic}\uFE0F?/gu;

/**
 * The emoji this room actually types.
 *
 * Measured over the reference corpus the same way the profiles are: the three
 * laugh keys are 72% of every emoji glyph, and one more takes it to 89%. The
 * rest of the tail is one-offs that belong to individual people. Anything
 * outside this set is a model picking a picture to match a mood rather than a
 * person reaching for the key they always reach for, which is what "strangers
 * really did him dirty" with an angry-devil glyph was: a real chatter would
 * have typed the crying-laugh one, or nothing at all.
 */
const CHAT_EMOJI = new Set(["\u{1F602}", "\u{1F923}", "\u{1F62D}", "\u{1F60D}", "\u{1F639}", "\u{1F601}", "\u{1F970}", "\u2764", "\u{1F5A4}", "\u{1F497}"]);
/** Looks like a channel emote code: lowercase prefix then a capital. */
const EMOTE_SHAPE = /^[a-z0-9]{2,}[A-Z][A-Za-z0-9]*$/;

interface Availability {
  ready: boolean;
  reason: string | null;
  checkedAt: number;
  cooldownUntil: number;
}

interface Epoch {
  sessionId: string | null;
  turns: number;
  contextTokens: number;
  resets: number;
  /** The next request must open with a snapshot. */
  needsSnapshot: boolean;
}

export class BotManager {
  private room: Room;
  private stream: StreamState;
  private buffer = new CandidateBuffer();
  private isRunning = false;

  // --- loops ---
  private roomTimer: NodeJS.Timeout | null = null;
  private generationTimer: NodeJS.Timeout | null = null;
  private sendTimer: NodeJS.Timeout | null = null;
  private reviewTimer: NodeJS.Timeout | null = null;
  /** Set while Review first is on and auto mode is running. */
  private review: ReviewLink | null = null;
  private reviewCounts = { approved: 0, rejected: 0, edited: 0 };
  private roomPassInFlight = false;
  private lastRoomPollAt = 0;
  private lastPrunedAt = 0;
  private lastPrunedShape = "";
  private roomChangedAt = 0;

  private ownLogins = new Set<string>();
  private slotLogins = new Map<number, string>();
  private sendableSlots = new Set<number>();

  // --- cadence ---
  /** When the send loop should next *attempt* a send. */
  private nextSendAt = 0;
  /** When the next message should *land*. The interval the operator set. */
  private sendTargetAt = 0;
  private dispatchInFlight = false;
  private lastSentAt: number | null = null;
  private lastDispatchStartedAt: number | null = null;
  private holds: Record<string, number> = {};
  private lastHold: string | null = null;
  private lastHoldKind: HoldKind | null = null;
  private lastHoldLoggedAt = 0;
  /** When the send clock first found the buffer empty in the current episode. */
  private starvingSince: number | null = null;

  // --- generation ---
  private generationInFlight = false;
  private lastGenerationAt = 0;
  private lastGenerationFailedAt = 0;
  private lastGenerationHold: string | null = null;
  private lastAvoidance: Avoidance = NO_AVOIDANCE;
  /** The derived room view, recomputed when the room changes rather than on a clock. */
  private assessment: RoomAssessment | null = null;
  private assessedAt = 0;
  private assessedShape = "";
  private modelSeenSeq = 0;
  private epoch: Epoch = { sessionId: null, turns: 0, contextTokens: 0, resets: 0, needsSnapshot: true };

  // --- accounts ---
  private availability = new Map<number, Availability>();
  private probeCursor = 0;
  private slotSendLog = new Map<number, number[]>();
  private quarantineUntil = new Map<number, number>();

  // --- counters ---
  private sent = 0;
  private blocked = 0;
  private dropped = 0;
  private integrityErrors = 0;
  private modelCalls = 0;
  private lastMessage: string | null = null;
  private lastError: string | null = null;
  private lastBlockReason: string | null = null;
  private decisions: BotDecision[] = [];
  private allDecisions: BotDecision[] = [];
  /**
   * Every message this auto mode session actually landed, oldest first.
   *
   * The one record of a successful send: the dispatcher appends when Twitch
   * takes the message, and the room's integrity pass rewrites the text with
   * what came back or removes the entry when what came back was not ours. The
   * status panel's recent-message strip reads from here too, so there is no
   * second list to disagree with it.
   */
  private history: AutoModeMessage[] = [];
  /** Bumped on every start, so the panel knows a new session began. */
  private historySessionId = 0;
  private historyTrimmed = 0;
  private lastMetaAt = 0;
  private metaInFlight = false;
  /** When auto mode started, for the per-minute rates. */
  private startedAt = 0;

  private knowledge = new KnowledgeBase();
  private profiles = new ProfileLibrary();
  private metrics = new Metrics();
  private recorder: SessionRecorder;
  /** Per-account identity state, keyed by login. */
  private moods = new Map<string, SessionMood>();
  private memories = new Map<string, PersonaMemory>();

  constructor(
    private views: ChatViews,
    private store: Store,
    private provider: BatchSource,
    private readonly onChange: () => void,
    /**
     * Told when the send history changed. Separate from `onChange` because the
     * history is pushed on its own channel rather than inside every status
     * snapshot. Optional: the replay and bench harnesses have no window.
     */
    private readonly onHistoryChange: () => void = () => {},
  ) {
    const channel = store.channel.trim().toLowerCase();
    this.room = new Room(channel);
    this.stream = new StreamState(channel);
    this.knowledge.setChannel(channel);
    this.recorder = new SessionRecorder(join(this.userDataDirectory(), "sessions"), this.store.recordSessions ?? false);
  }

  private userDataDirectory(): string {
    try {
      const electron = require("electron") as { app?: { getPath(name: string): string } };
      return electron.app?.getPath("userData") ?? join(process.cwd(), ".tim");
    } catch {
      return join(process.cwd(), ".tim");
    }
  }

  // --- lifecycle ---------------------------------------------------------------------

  /**
   * @param options.manualTicks Do not schedule the loops; the caller drives
   *                            `tick()` itself (the replay harness).
   */
  public start(options: { manualTicks?: boolean } = {}): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.startedAt = Date.now();
    // A new auto mode session, so a new history. Nothing else clears it: the
    // panel must survive switching accounts, opening settings and reloading a
    // chat view.
    this.history = [];
    this.historyTrimmed = 0;
    this.historySessionId += 1;
    const channel = this.store.channel.trim().toLowerCase();
    this.room = new Room(channel);
    this.stream = new StreamState(channel);
    this.knowledge.setChannel(channel);
    this.loadEmotes(channel);
    this.buffer = new CandidateBuffer();
    this.nextSendAt = 0;
    this.sendTargetAt = 0;
    this.starvingSince = null;
    this.lastRoomPollAt = 0;
    this.lastPrunedAt = 0;
    this.lastPrunedShape = "";
    this.assessment = null;
    this.assessedShape = "";
    this.lastAvoidance = NO_AVOIDANCE;
    this.lastGenerationHold = null;
    this.lastMetaAt = 0;
    this.modelSeenSeq = 0;
    this.epoch = { sessionId: null, turns: 0, contextTokens: 0, resets: 0, needsSnapshot: true };
    this.availability.clear();
    this.quarantineUntil.clear();
    this.holds = {};
    this.lastHold = null;
    this.lastHoldKind = null;
    this.moods.clear();
    this.memories.clear();
    this.metrics = new Metrics();
    this.recorder.setEnabled(this.store.recordSessions ?? false);
    this.recorder.open(channel);
    this.attachTranscript();
    this.reviewCounts = { approved: 0, rejected: 0, edited: 0 };
    if (!options.manualTicks) {
      this.scheduleRoomLoop();
      this.scheduleGenerationLoop();
      this.scheduleSendLoop();
      if (this.reviewing()) this.startReview();
    }
    this.onHistoryChange();
  }

  public stop(): void {
    this.isRunning = false;
    this.stopReview();
    for (const timer of [this.roomTimer, this.generationTimer, this.sendTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.roomTimer = null;
    this.generationTimer = null;
    this.sendTimer = null;
    this.stream.stop();
    this.saveEmotes(this.store.channel.trim().toLowerCase());
  }

  /** Settings changed. Re-reads what applies live; restarts on a channel change. */
  public refresh(): void {
    const channel = this.store.channel.trim().toLowerCase();
    const changed = this.room && this.stream.metadata().channel !== channel;
    if (this.store.autoModeEnabled) {
      if (!this.isRunning) this.start();
      else if (changed) {
        this.stop();
        this.start();
      }
    } else if (this.isRunning) {
      this.stop();
    }
    if (this.isRunning && this.reviewing() !== (this.review !== null)) {
      // Switching either way empties the buffer: unreviewed candidates must
      // not post once Review first is on, and candidates written for review
      // carry its long wait, which is wrong for posting directly.
      for (const { candidate, reason, detail } of this.buffer.clear("cleared", "Review first was switched")) this.invalidated(candidate, reason, detail);
      if (this.reviewing()) this.startReview();
      else this.stopReview();
    }
    this.onChange();
  }

  // --- review first ----------------------------------------------------------------------

  private reviewing(): boolean {
    return this.store.reviewFirst === true;
  }

  private reviewConfigured(): boolean {
    return Boolean(this.store.reviewUrl) && Boolean(this.store.reviewKey);
  }

  private startReview(): void {
    if (this.review) return;
    this.review = new ReviewLink(() => ({ url: this.store.reviewUrl, key: this.store.reviewKey }));
    this.scheduleReviewLoop();
  }

  private stopReview(): void {
    if (this.reviewTimer) clearTimeout(this.reviewTimer);
    this.reviewTimer = null;
    const link = this.review;
    this.review = null;
    // Whatever is still on the page will never be posted; take it off.
    void link?.withdrawAll();
  }

  private scheduleReviewLoop(): void {
    if (!this.isRunning || !this.review) return;
    this.reviewTimer = setTimeout(() => {
      void this.reviewPass().finally(() => this.scheduleReviewLoop());
    }, REVIEW_POLICY.syncMs);
  }

  /** Push new candidates, withdraw stale ones, apply decisions. */
  private async reviewPass(): Promise<void> {
    const link = this.review;
    if (!this.isRunning || !link || !this.reviewConfigured()) return;
    const now = Date.now();
    this.pruneBuffer(now);
    const waiting = this.buffer.all().filter((c) => c.review === "pending" && c.expiresAt > now);
    const push = waiting.filter((c) => !link.has(c.id)).map((c) => this.reviewItem(c));
    const wasConnected = link.connected;
    const decisions = await link.sync(push, new Set(waiting.map((c) => c.id)));
    if (link !== this.review) return;
    for (const decision of decisions ?? []) this.applyDecision(decision);
    if ((decisions?.length ?? 0) > 0 || wasConnected !== link.connected) this.onChange();
  }

  private reviewItem(candidate: Candidate): ReviewItem {
    const plan = candidate.plan;
    const anchor = plan.anchorId ? this.room.messageById(plan.anchorId) : null;
    const meta = this.stream.metadata();
    return {
      id: candidate.id,
      login: candidate.login,
      text: candidate.text,
      act: plan.act,
      replyTo: plan.anchorText ? { author: anchor?.author ?? plan.targetName ?? "chat", text: plan.anchorText.slice(0, 600) } : null,
      context: this.room.snapshotLines(6).map((line) => ({
        author: line.author,
        text: line.text.slice(0, 600),
        who: line.speaker === "us" ? "ours" : line.speaker === "streamer" ? "streamer" : "viewer",
      })),
      title: meta.title,
      category: meta.category,
      createdAt: candidate.createdAt,
      expiresAt: candidate.expiresAt,
    };
  }

  private applyDecision(decision: ReviewDecision): void {
    const candidate = this.buffer.all().find((c) => c.id === decision.candidateId);
    // Invalidated while the reviewer was deciding: the room moved on first.
    if (!candidate || candidate.review !== "pending") return;
    if (decision.action === "reject") {
      this.buffer.remove(candidate.id);
      this.reviewCounts.rejected += 1;
      this.note("dropped", `rejected by ${decision.by}`, candidate.slot, candidate.text, candidate.intent);
      return;
    }
    const text = decision.text.replace(/\s+/g, " ").trim();
    if (text !== "" && text !== candidate.text) {
      this.saveEdit(candidate, text, decision.by);
      candidate.text = text;
      candidate.intent = deriveIntent(text, candidate.plan);
      this.reviewCounts.edited += 1;
    }
    candidate.review = "approved";
    candidate.reviewedBy = decision.by;
    candidate.expiresAt = Date.now() + REVIEW_POLICY.approvedWindowMs;
    this.reviewCounts.approved += 1;
    // The send clock may be sleeping on a "waiting for approval" retry.
    this.nextSendAt = Math.min(this.nextSendAt, Date.now());
  }

  /** Reviewers' edits, kept as examples of what they wanted instead. */
  private saveEdit(candidate: Candidate, edited: string, by: string): void {
    try {
      const dir = this.userDataDirectory();
      mkdirSync(dir, { recursive: true });
      const entry = {
        at: Date.now(),
        channel: this.store.channel.trim().toLowerCase(),
        login: candidate.login,
        act: candidate.plan.act,
        original: candidate.text,
        edited,
        by,
      };
      appendFileSync(join(dir, "review-edits.jsonl"), JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // Losing an example must never stop a message.
    }
  }

  private reviewStatus(now: number): ReviewStatus | null {
    if (!this.isRunning || !this.review) return null;
    const all = this.buffer.all().filter((c) => c.expiresAt > now);
    return {
      configured: this.reviewConfigured(),
      connected: this.review.connected,
      reviewers: this.review.reviewers,
      waiting: all.filter((c) => c.review === "pending").length,
      ready: all.filter((c) => c.review === "approved").length,
      ...this.reviewCounts,
      lastError: this.review.lastError,
    };
  }

  /** Why nothing approved is ready, in the words the panel shows. */
  private reviewHold(now: number): string {
    const link = this.review;
    if (!link || !link.connected) return `can't reach the review page${link?.lastError ? ` (${link.lastError})` : ""}`;
    if (link.reviewers.length === 0) return "nobody has the review page open";
    const waiting = this.buffer.all().filter((c) => c.review === "pending" && c.expiresAt > now).length;
    return waiting === 0 ? "writing messages for review" : `waiting for approval (${waiting} on the review page)`;
  }

  public setCadenceMode(_mode: CadenceMode): void {
    // Read live from the store by each loop; nothing to reschedule. Switching
    // into strict should not make the operator wait out an adaptive hold, so
    // the send clock is brought forward and any hold is dropped.
    this.nextSendAt = Math.min(this.nextSendAt, Date.now());
    this.lastHold = null;
    this.lastHoldKind = null;
    this.onChange();
  }

  public setAccounts(accounts: { slot: number; login: string | null }[]): void {
    this.ownLogins = new Set(
      accounts.map((a) => a.login).filter((login): login is string => login !== null).map((login) => login.toLowerCase()),
    );
    this.slotLogins = new Map(accounts.filter((a) => a.login !== null).map((a) => [a.slot, a.login as string]));
    this.sendableSlots = new Set(accounts.filter((a) => a.login !== null).map((a) => a.slot));
  }

  public activeChatters(): number {
    return this.room.activeChatters(ACTIVITY_WINDOW_MS);
  }

  private attachTranscript(): void {
    const file = this.store.transcriptFile ?? process.env.CHATTER_TRANSCRIPT_FILE ?? null;
    if (!file) {
      this.stream.attachTranscript(null);
      return;
    }
    const inner = new FileTailTranscript(file);
    this.stream.attachTranscript({
      describe: () => inner.describe(),
      stop: () => inner.stop(),
      start: (onUtterance) =>
        inner.start((text, at) => {
          onUtterance(text, at);
          this.room.markEvent(Math.max(0.5, this.stream.latestSalience()), at);
          this.recorder.write({ kind: "utterance", t: at, text, via: "voice" });
        }),
    });
  }

  private emoteFile(channel: string): string {
    return join(this.userDataDirectory(), `emotes-${channel.replace(/[^a-z0-9_]/gi, "_")}.json`);
  }

  private loadEmotes(channel: string): void {
    try {
      const file = this.emoteFile(channel);
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { code: string; count: number; lastSeenAt: number }[];
      if (Array.isArray(parsed)) this.room.seedEmotes(parsed.filter((e) => typeof e.code === "string").slice(0, 60));
    } catch {
      // Cache is optional.
    }
  }

  private saveEmotes(channel: string): void {
    try {
      const observed = this.room.observedEmotes().slice(0, 60);
      if (observed.length === 0) return;
      const dir = this.userDataDirectory();
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(this.emoteFile(channel), JSON.stringify(observed), "utf8");
    } catch {
      // Cache is optional.
    }
  }

  // --- identity ----------------------------------------------------------------------

  private personaForSlot(slot: number): Persona {
    return personaFor(this.slotLogins.get(slot) ?? null, slot);
  }

  private moodFor(identity: string): SessionMood {
    let mood = this.moods.get(identity);
    if (!mood) {
      mood = newSessionMood();
      this.moods.set(identity, mood);
    }
    driftMood(mood);
    return mood;
  }

  private memoryFor(identity: string): PersonaMemory {
    let memory = this.memories.get(identity);
    if (!memory) {
      memory = newMemory();
      this.memories.set(identity, memory);
    }
    return memory;
  }

  // --- status ------------------------------------------------------------------------

  private activeProfile(): ActiveProfile {
    return this.profiles.select(this.stream.metadata().category, this.room.energy(), this.store.channel);
  }

  private intervalMs(): { min: number; max: number } {
    const min = Math.max(1, this.store.minInterval) * 1000;
    return { min, max: Math.max(min, this.store.maxInterval * 1000) };
  }

  private cadenceStatus(): CadenceStatus {
    const { min, max } = this.intervalMs();
    const totals = this.metrics.totals();
    const gaps = totals.gaps;
    const band = this.metrics.gapsInBand(min, max);
    return {
      mode: this.store.cadenceMode,
      minMs: min,
      maxMs: max,
      /** When the loop next tries. */
      nextSendAt: this.isRunning ? this.nextSendAt : null,
      /** When the next message should land. */
      sendTargetAt: this.isRunning && this.sendTargetAt > 0 ? this.sendTargetAt : null,
      dispatchLeadMs: this.dispatchLeadMs(),
      attempts: totals.sendAttempts,
      lastGapMs: gaps.last,
      meanGapMs: gaps.mean,
      gapP50Ms: gaps.p50,
      gapP90Ms: gaps.p90,
      gapsInBand: band.total === 0 ? null : Number((band.inside / band.total).toFixed(3)),
      lastHold: this.lastHold,
      lastHoldKind: this.lastHoldKind,
      holds: { ...this.holds },
      blockedBy: totals.blockedBy,
      semanticHolds: totals.semanticHolds,
      semanticHoldsBy: totals.semanticHoldsBy,
      strictReroutes: totals.strictReroutes,
    };
  }

  /**
   * What the room is doing, kept strictly apart from what the send clock is
   * doing. A saturated beat is a fact about the room; in strict cadence it
   * changes the plan and the panel says so, rather than reporting it as
   * though auto mode had stopped.
   */
  private roomDiagnostics(): RoomDiagnostics {
    const now = Date.now();
    const assessment = this.roomAssessment(now);
    const state = this.room.state(now);
    const semantics = assessment.semantics;
    const note = semantics.roomDead
      ? "nobody in chat"
      : semantics.beatSaturated
        ? "current beat saturated"
        : semantics.topicSaturated && semantics.leadingTopic
          ? `topic "${semantics.leadingTopic}" covered`
          : semantics.weDominate
            ? `our accounts are ${Math.round(semantics.ourShare * 100)}% of recent chat`
            : semantics.nothingNew
              ? "nothing new since our last message"
              : assessment.reasons.length > 0
                ? assessment.reasons.join(", ")
                : `${state.energy}, ${state.phase}`;
    // Strict cadence answers a saturated room by re-aiming the batch; adaptive
    // answers it with silence. The panel names whichever is happening.
    const action =
      this.store.cadenceMode === "strict"
        ? describeAvoidance(assessment.avoid)
        : assessment.hold !== null
          ? "holding"
          : null;
    const totals = this.metrics.totals();
    const elapsedMin = this.startedAt === 0 ? 0 : (now - this.startedAt) / 60_000;
    return {
      energy: state.energy,
      phase: state.phase,
      note,
      action,
      active: assessment.active,
      beatSaturated: semantics.beatSaturated,
      topicSaturated: semantics.topicSaturated,
      weDominate: semantics.weDominate,
      leadingTopic: semantics.leadingTopic,
      ourShare: Number(semantics.ourShare.toFixed(2)),
      topics: state.topics,
      updates: totals.roomUpdates,
      linesIngested: totals.roomLines,
      updatesPerMinute: elapsedMin <= 0 ? null : Number((totals.roomUpdates / elapsedMin).toFixed(1)),
      lastUpdateAt: this.roomChangedAt || null,
      pollMs: ROOM_POLL_MS,
    };
  }

  private generationStatus(): GenerationStatus {
    const t = this.metrics.totals();
    const now = Date.now();
    const valid = this.buffer.all().filter((c) => c.expiresAt > now).length;
    const promptTokens = t.tokens.input + t.tokens.cacheWrite + t.tokens.cacheRead;
    return {
      calls: t.modelCalls,
      failures: t.failedCalls,
      candidatesGenerated: t.candidates,
      candidatesValid: t.validCandidates,
      candidatesSent: t.sent,
      candidatesInvalidated: t.invalidated,
      invalidatedBy: t.invalidatedBy,
      queueDepth: this.buffer.size(),
      queueValid: valid,
      refillDepth: this.refillDepth(),
      refillInFlight: this.generationInFlight,
      refills: t.refills,
      refillsBy: t.refillsBy,
      refillHold: this.lastGenerationHold,
      callsPerMinute: this.startedAt === 0 || now <= this.startedAt ? null : Number((t.modelCalls / ((now - this.startedAt) / 60_000)).toFixed(2)),
      starvation: t.starvation,
      starvationMs: t.starvationMs,
      starvationMaxMs: t.starvationMaxMs,
      starvingForMs: this.starvingSince === null ? null : now - this.starvingSince,
      lastBatchAt: t.lastBatch?.at ?? null,
      lastBatchPlans: t.lastBatch?.plans ?? 0,
      lastBatchCandidates: t.lastBatch?.candidates ?? 0,
      lastLatencyMs: t.lastLatencyMs,
      latencyP50Ms: t.latencyP50Ms,
      latencyP95Ms: t.latencyP95Ms,
      candidateAgeAtSendMs: t.candidateAgeAtSendMs,
      epoch: {
        turns: this.epoch.turns,
        contextTokens: this.epoch.contextTokens,
        resets: this.epoch.resets,
        persistent: this.provider.supportsSessions?.() === true,
      },
      tokens: t.tokens,
      callsPerSent: t.sent === 0 ? null : Number((t.modelCalls / t.sent).toFixed(2)),
      costPerSent: t.sent === 0 || t.tokens.costUsd === null ? null : Number((t.tokens.costUsd / t.sent).toFixed(4)),
      tokensPerSent: t.sent === 0 ? null : Math.round(promptTokens / t.sent),
    };
  }

  public getStatus(): BotStatus {
    const configured = this.store.slots.length;
    const sendable = this.store.slots.filter((slot) => this.sendableSlots.has(slot)).length;
    const profile = this.activeProfile();
    const meta = this.stream.metadata();
    return {
      running: this.isRunning,
      activeChatters: this.activeChatters(),
      activeChatterNames: this.room.activeChatterNames(ACTIVITY_WINDOW_MS),
      chatLines: this.room.size,
      configuredSlots: configured,
      sendableSlots: sendable,
      sent: this.sent,
      blocked: this.blocked,
      dropped: this.dropped,
      integrityErrors: this.integrityErrors,
      modelCalls: this.modelCalls,
      generation: this.generationStatus(),
      cadence: this.cadenceStatus(),
      room: this.roomDiagnostics(),
      knowledge: this.knowledgeSummary(),
      lastSentAt: this.lastSentAt,
      lastMessage: this.lastMessage,
      recentMessages: this.history.slice(-5).map((entry) => ({ slot: entry.slot, text: entry.text })),
      decisions: this.decisions.slice(-6),
      lastError: this.lastError,
      holdReason: this.holdReason(),
      stream: {
        title: meta.title,
        category: meta.category,
        live: meta.live,
        profile: profile.id,
        profileCalibrated: profile.calibrated,
        transcript: this.stream.transcriptDescription(),
        facts: this.stream.establishedFacts().slice(0, 6).map((f) => `${f.subject} = ${f.value}`),
        phase: this.room.reaction().phase,
        emotes: this.room.observedEmotes().length,
        recording: this.recorder.currentFile(),
      },
      realised: this.metrics.report(profile),
      review: this.reviewStatus(Date.now()),
    };
  }

  private knowledgeSummary(): string {
    const status = this.knowledge.getStatus();
    if (!status.ok) return "Knowledge base not found — using built-in rules only.";
    const vocabulary = this.knowledge.getVocabulary();
    const parts = [
      `runtime core${status.community ? ` + ${status.community.replace(/\\/g, "/")}` : ""}`,
      `~${status.approxTokens.toLocaleString()} system tokens`,
      `${status.lexiconEntries} lexicon entries`,
      `${vocabulary.excluded.length} excluded terms`,
    ];
    if (status.missing.length > 0) parts.push(`missing: ${status.missing.join(", ")}`);
    return parts.join(", ");
  }

  /**
   * Why nothing is going out — and only ever when nothing is going out.
   *
   * A semantic finding is never phrased as though auto mode had stopped. In
   * strict cadence it is not a hold at all: it changed the batch, upstream,
   * and the panel reports it under Room. In adaptive it is labelled as the
   * deliberate choice it is.
   */
  private holdReason(): string | null {
    if (!this.store.autoModeEnabled) return "Auto Mode is off.";
    if (this.store.slots.length === 0) return "No account slots are set up.";
    const sendable = this.store.slots.filter((slot) => this.sendableSlots.has(slot));
    if (sendable.length === 0) return "No slot is signed in to Twitch — sign in from the account banner.";
    if (this.provider.isRateLimited() && this.validCandidates(Date.now()) === 0) {
      return this.provider.holdReason?.() ?? "Claude usage limit reached; waiting for the reset.";
    }
    const names = this.room.activeChatterNames(ACTIVITY_WINDOW_MS);
    if (names.length < this.store.minChatters) {
      const who = names.length > 0 ? ` — counting ${names.join(", ")}` : "";
      return `Waiting for people in chat (${names.length} of ${this.store.minChatters})${who}.`;
    }
    if (this.room.size === 0) return "No chat messages read yet.";
    if (this.lastBlockReason) return "Waiting on Twitch — " + this.lastBlockReason + ".";
    if (this.reviewing()) {
      if (!this.reviewConfigured()) return "Review first needs the review page address and key. Add them in Auto Mode settings.";
      const now = Date.now();
      if (!this.buffer.all().some((c) => c.review === "approved" && c.expiresAt > now)) {
        const why = this.reviewHold(now);
        return why[0]!.toUpperCase() + why.slice(1) + ".";
      }
    }
    if (this.lastHoldKind === "semantic" && this.lastHold) return "Adaptive hold — " + this.lastHold + ".";
    if (this.lastHoldKind === "starved" && this.starvingSince !== null) return "Waiting for candidates.";
    if (this.lastHoldKind === "account" && this.lastHold) return this.lastHold[0]!.toUpperCase() + this.lastHold.slice(1) + ".";
    return null;
  }

  private log(decision: BotDecision): void {
    this.decisions.push(decision);
    if (this.decisions.length > DECISION_LOG_LIMIT) this.decisions = this.decisions.slice(-DECISION_LOG_LIMIT);
    this.allDecisions.push(decision);
    if (this.allDecisions.length > 5000) this.allDecisions = this.allDecisions.slice(-5000);
    if (decision.outcome !== "sent" && decision.outcome !== "batch") {
      this.recorder.write({ kind: "decision", t: decision.at, outcome: decision.outcome, reason: decision.reason, candidate: decision.candidate });
    }
    if (DEBUG) {
      const parts = [`[auto] ${decision.outcome}`];
      if (decision.slot !== null) parts.push(`slot ${decision.slot}`);
      if (decision.intent) parts.push(`intent ${decision.intent}`);
      if (decision.candidate) parts.push(`"${decision.candidate}"`);
      parts.push(`— ${decision.reason}`);
      console.log(parts.join(" | "));
    }
    this.onChange();
  }

  private note(outcome: BotDecision["outcome"], reason: string, slot: number | null = null, candidate: string | null = null, intent: string | null = null, score: number | null = null): void {
    this.log({ at: Date.now(), outcome, slot, reason, intent, candidate, duplicateScore: score, promptTokens: null, calledModel: false });
  }

  /** Every decision this session, for offline analysis. */
  public decisionLog(): BotDecision[] {
    return [...this.allDecisions];
  }

  public metricsTotals() {
    return this.metrics.totals();
  }

  // --- the loops -----------------------------------------------------------------------------

  /**
   * The room loop. Reschedules itself only once a pass has finished, so a slow
   * `readChat` — it executes script inside a Twitch renderer — delays the next
   * look at chat and nothing else. The send clock is a different timer and
   * does not know this pass exists.
   */
  private scheduleRoomLoop(): void {
    if (!this.isRunning) return;
    this.roomTimer = setTimeout(() => {
      void this.roomPass().finally(() => this.scheduleRoomLoop());
    }, ROOM_POLL_MS);
  }

  /**
   * The generation loop's heartbeat. Refills are normally triggered by the
   * events that can make one necessary — a new line, a send, a batch landing —
   * and this only catches the cases none of those cover (a candidate ageing
   * out of the buffer with the room completely still).
   */
  private scheduleGenerationLoop(): void {
    if (!this.isRunning) return;
    this.generationTimer = setTimeout(() => {
      this.generationPass("heartbeat");
      this.scheduleGenerationLoop();
    }, GENERATION_TICK_MS);
  }

  /**
   * The send loop. Sleeps until the next send is due rather than polling a
   * fixed grid, so the realised gap is the configured gap and not the
   * configured gap rounded up to a tick.
   */
  private scheduleSendLoop(): void {
    if (!this.isRunning) return;
    const wait = Math.max(SEND_TICK_MIN_MS, Math.min(SEND_TICK_MAX_MS, this.nextSendAt - Date.now()));
    this.sendTimer = setTimeout(() => {
      try {
        this.sendPass();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
      this.scheduleSendLoop();
    }, wait);
  }

  /**
   * One pass of every loop, in order. Public so the offline harness can drive
   * the pipeline on a virtual clock; each loop still applies its own cadence,
   * so a harness ticking at 20 ms gets a 20 ms send clock and a 250 ms room
   * poll, exactly as the live app does.
   */
  public async tick(): Promise<void> {
    if (!this.isRunning) return;
    try {
      await this.roomPass();
      this.generationPass("heartbeat");
      this.sendPass();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  // --- loop A: room and events ----------------------------------------------------------------

  /**
   * Keep the application's understanding of chat fresh. Ingest, verify our own
   * echoes, refresh the derived view, re-judge the buffer. Local and cheap:
   * this pass never calls the model, and the derived view is only recomputed
   * when the room's shape actually changed.
   */
  private async roomPass(): Promise<void> {
    if (!this.isRunning || this.roomPassInFlight) return;
    const now = Date.now();
    if (now - this.lastRoomPollAt < ROOM_POLL_MS) {
      // Called faster than the poll floor (a fine-grained harness tick, or a
      // send loop asking for a fresh view). Refresh what is free; do not
      // scrape a DOM that cannot have changed meaningfully.
      this.refreshRoomView(now);
      return;
    }
    this.roomPassInFlight = true;
    this.lastRoomPollAt = now;
    try {
      const added = await this.pollChat();
      this.maybeRefreshMeta();
      await this.probeAvailability();
      const after = Date.now();
      if (added > 0) {
        this.metrics.recordRoomUpdate(added);
        this.roomChangedAt = after;
      }
      this.refreshRoomView(after);
      // Event-driven: new chat is the reason a buffered candidate may have
      // gone stale and the reason a refill may now be worth making.
      if (added > 0) this.generationPass("room-event");
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.roomPassInFlight = false;
    }
  }

  /** Re-derive the room's semantics and re-judge the buffer, if either is stale. */
  private refreshRoomView(now: number): void {
    this.roomAssessment(now);
    this.pruneBuffer(now);
  }

  /**
   * How the room reads. Recomputed when the room's shape changes or the view
   * ages out, not on every call: the send loop asks several times a second.
   */
  private roomAssessment(now = Date.now()): RoomAssessment {
    const shape = `${this.room.cursor}:${this.room.decisiveVersion}:${this.stream.groundingVersion}:${this.lastSentAt ?? 0}`;
    if (this.assessment && this.assessedShape === shape && now - this.assessedAt < ROOM_VIEW_TTL_MS) return this.assessment;
    this.assessment = assessRoom({
      room: this.room,
      stream: this.stream,
      lastSentAt: this.lastSentAt,
      intervalMs: this.intervalMs().min,
      now,
    });
    this.assessedShape = shape;
    this.assessedAt = now;
    this.lastAvoidance = this.assessment.avoid;
    return this.assessment;
  }

  // --- ingest -----------------------------------------------------------------------------------

  private async pollChat(): Promise<number> {
    const rows = await this.views.readChat(40);
    if (rows.length === 0) return 0;
    const added = this.room.ingestDetailed(rows, this.ownLogins);
    for (const line of added) this.absorb(line);
    for (const event of this.room.drainIntegrityEvents()) this.handleIntegrity(event);
    return added.length;
  }

  private absorb(line: RoomMessage): void {
    this.stream.ingestChatLine(line.text, line.speaker, line.at);
    this.recorder.write({
      kind: "chat",
      t: line.at,
      id: line.id,
      author: line.author,
      login: line.login,
      text: line.text,
      role: line.speaker,
      ours: line.speaker === "us",
      historical: line.isHistorical,
      emotes: line.emotes,
    });
    if (line.speaker === "viewer") {
      for (const match of line.text.matchAll(/@([A-Za-z0-9_]{3,25})/g)) {
        const login = (match[1] ?? "").toLowerCase();
        if (this.ownLogins.has(login)) this.memoryFor(login).mentionedBy = { who: line.author, at: line.at };
      }
    }
  }

  /**
   * What the room found when one of our own logins produced a line. A
   * mismatch is a send-integrity failure: the account is quarantined, its
   * composer reset, and the line is never counted as a success.
   */
  private handleIntegrity(event: IntegrityEvent): void {
    if (event.kind === "verified") {
      // What Twitch published, not what the model wrote: the history shows the
      // line as it rendered in chat.
      this.confirmHistory(event.claimId, event.actual);
      return;
    }
    if (event.kind === "unclaimed") {
      this.recorder.write({ kind: "integrity", t: event.at, outcome: "unclaimed", login: event.login, expected: null, actual: event.actual, messageId: event.messageId });
      return;
    }
    this.integrityErrors += 1;
    const slot = event.slot ?? [...this.slotLogins.entries()].find(([, login]) => login.toLowerCase() === event.login)?.[0] ?? null;
    if (slot !== null) {
      this.quarantineUntil.set(slot, Date.now() + INTEGRITY_QUARANTINE_MS);
      this.availability.set(slot, { ready: false, reason: "composer reset after a send-integrity error", checkedAt: Date.now(), cooldownUntil: Date.now() + INTEGRITY_QUARANTINE_MS });
      this.views.resetComposer?.(slot);
    }
    // Never counted as a success, so it leaves the history as well as the
    // counters.
    this.dropHistory(event.claimId);
    this.lastError = `send integrity: ${event.login} posted "${event.actual.slice(0, 60)}" instead of "${(event.expected ?? "").slice(0, 60)}"`;
    this.recorder.write({ kind: "integrity", t: event.at, outcome: "mismatch", login: event.login, expected: event.expected, actual: event.actual, messageId: event.messageId });
    this.note("integrity", this.lastError, slot, event.actual);
  }

  private maybeRefreshMeta(): void {
    const now = Date.now();
    if (this.metaInFlight || now - this.lastMetaAt < META_REFRESH_MS) return;
    const reader = this.views.readStreamMeta;
    if (typeof reader !== "function") return;
    this.metaInFlight = true;
    this.lastMetaAt = now;
    void reader
      .call(this.views, this.store.channel)
      .then((meta) => {
        if (!meta) return;
        const before = this.stream.groundingVersion;
        this.stream.ingestMetadata(meta);
        if (this.stream.groundingVersion !== before || this.lastMetaAt === now) {
          const m = this.stream.metadata();
          this.recorder.write({ kind: "meta", t: Date.now(), channel: m.channel, title: m.title, category: m.category, live: m.live });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.metaInFlight = false;
        this.onChange();
      });
  }

  // --- accounts ------------------------------------------------------------------------------------

  /**
   * Keeps every sendable slot's readiness fresh without the dispatch path
   * ever waiting on a page.
   *
   * A slot with no reading at all cannot be picked, so all of those are
   * probed together on the pass that finds them — in parallel, since the
   * views are independent. One slot per pass was enough while the pass ran
   * every 250 ms; behind a 1.2 s chat scrape it left the last of nine
   * accounts unprobed for eleven seconds, and the send clock spent that time
   * reporting that no account could send. After the first pass this settles
   * back to one refresh per pass, round robin.
   */
  private async probeAvailability(): Promise<void> {
    const slots = this.store.slots.filter((slot) => this.sendableSlots.has(slot));
    if (slots.length === 0) return;
    const now = Date.now();

    const probe = async (slot: number): Promise<void> => {
      const gate = await this.views.sendGate(slot, 0);
      this.availability.set(slot, {
        ready: gate.ready,
        reason: gate.reason ?? null,
        checkedAt: Date.now(),
        cooldownUntil: gate.cooldownSeconds ? Date.now() + gate.cooldownSeconds * 1000 : 0,
      });
    };

    const unknown = slots.filter((slot) => !this.availability.has(slot));
    if (unknown.length > 0) {
      await Promise.all(unknown.slice(0, MAX_PARALLEL_PROBES).map(probe));
      return;
    }

    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[(this.probeCursor + i) % slots.length] as number;
      const known = this.availability.get(slot);
      if (known && now - known.checkedAt < AVAILABILITY_TTL_MS) continue;
      if (known && known.cooldownUntil > now) continue;
      this.probeCursor = (this.probeCursor + i + 1) % slots.length;
      await probe(slot);
      return;
    }
  }

  private overBudget(slot: number, now: number): boolean {
    const log = this.slotSendLog.get(slot);
    if (!log) return false;
    const live = log.filter((at) => now - at < SEND_WINDOW_MS);
    this.slotSendLog.set(slot, live);
    return live.length >= SEND_BUDGET;
  }

  private recordSend(slot: number, at: number): void {
    const log = (this.slotSendLog.get(slot) ?? []).filter((t) => at - t < SEND_WINDOW_MS);
    log.push(at);
    this.slotSendLog.set(slot, log);
  }

  // --- session send history -----------------------------------------------------------------

  /**
   * A message Twitch took. Keyed by the room claim, so the integrity pass can
   * find it again when our own line comes back.
   */
  private recordHistory(claimId: string, at: number, slot: number, login: string, text: string): void {
    this.history.push({ id: claimId, at, slot, login: login.toLowerCase(), text, verified: false });
    if (this.history.length > SEND_HISTORY_LIMIT) {
      this.historyTrimmed += this.history.length - SEND_HISTORY_LIMIT;
      this.history = this.history.slice(-SEND_HISTORY_LIMIT);
    }
    this.onHistoryChange();
  }

  /** Our own line came back matching the claim: keep Twitch's rendering of it. */
  private confirmHistory(claimId: string | null, actual: string): void {
    if (claimId === null) return;
    const entry = this.history.find((row) => row.id === claimId);
    if (!entry) return;
    entry.text = actual;
    entry.verified = true;
    this.onHistoryChange();
  }

  /** The line that came back was not the one claimed: it was never a success. */
  private dropHistory(claimId: string | null): void {
    if (claimId === null) return;
    const before = this.history.length;
    this.history = this.history.filter((row) => row.id !== claimId);
    if (this.history.length !== before) this.onHistoryChange();
  }

  /** The current session's landed messages, oldest first. */
  public getHistory(): AutoModeHistory {
    return {
      sessionId: this.historySessionId,
      startedAt: this.startedAt,
      messages: this.history.map((entry) => ({ ...entry })),
      trimmed: this.historyTrimmed,
    };
  }

  /** The floor between one account's own messages. Independent of the room clock. */
  private accountCooldownMs(): number {
    const sendable = this.store.slots.filter((slot) => this.sendableSlots.has(slot)).length;
    const { min } = this.intervalMs();
    return Math.min(30_000, Math.max(2_000, min * Math.max(1, sendable - 1)));
  }

  /** Whether this slot may take the room's next turn right now. */
  private canSend(slot: number, now: number): boolean {
    if (!this.sendableSlots.has(slot)) return false;
    if ((this.quarantineUntil.get(slot) ?? 0) > now) return false;
    if (this.overBudget(slot, now)) return false;
    const last = this.room.lastSpokeAt(slot);
    if (last !== null && now - last < this.accountCooldownMs()) return false;
    const availability = this.availability.get(slot);
    if (!availability) return false;
    if (availability.cooldownUntil > now) return false;
    return availability.ready;
  }

  /**
   * Personas worth planning for: signed in, not quarantined, not over budget,
   * and off their own cooldown by the time the batch could arrive. A plan for
   * an account that cannot send when its candidate is ready is a candidate
   * that waits, ages, and is invalidated.
   */
  private eligiblePersonas(now: number): PlanPersona[] {
    const out: PlanPersona[] = [];
    const lead = (this.metrics.totals().latencyP95Ms ?? 2_700) + 1_000;
    const cooldown = this.accountCooldownMs();
    for (const slot of this.store.slots) {
      if (!this.sendableSlots.has(slot)) continue;
      if ((this.quarantineUntil.get(slot) ?? 0) > now) continue;
      if (this.overBudget(slot, now)) continue;
      const last = this.room.lastSpokeAt(slot);
      if (last !== null && last + cooldown > now + lead) continue;
      const availability = this.availability.get(slot);
      if (availability && !availability.ready && availability.cooldownUntil > now + lead) continue;
      const login = this.slotLogins.get(slot) ?? `slot${slot}`;
      const persona = this.personaForSlot(slot);
      out.push({ persona, mood: this.moodFor(persona.identity), memory: this.memoryFor(persona.identity), login, slot });
    }
    return out;
  }

  // --- buffer ------------------------------------------------------------------------------------------

  /**
   * Re-judge the buffer. Skipped when the room has not changed and nothing
   * can have aged out since the last pass: the judgement is semantic and
   * costs a fingerprint comparison per candidate, which is not free at the
   * rate the send loop runs.
   */
  private pruneBuffer(now = Date.now()): void {
    const shape = `${this.room.cursor}:${this.room.decisiveVersion}:${this.stream.groundingVersion}:${this.buffer.size()}`;
    if (shape === this.lastPrunedShape && now - this.lastPrunedAt < PRUNE_TTL_MS) return;
    this.lastPrunedShape = shape;
    this.lastPrunedAt = now;
    const removed = this.buffer.prune({
      now,
      room: this.room,
      stream: this.stream,
      sendable: this.sendableSlots,
      knownEmotes: new Set(this.room.observedEmotes().map((e) => e.code)),
    });
    for (const { candidate, reason, detail } of removed) this.invalidated(candidate, reason, detail);
    // A candidate leaving the buffer is exactly when a refill may be due.
    if (removed.length > 0) this.lastPrunedShape = "";
  }

  private invalidated(candidate: Candidate, reason: InvalidReason, detail: string): void {
    this.metrics.recordInvalidation(reason);
    this.recorder.write({ kind: "invalidated", t: Date.now(), planId: candidate.plan.planId, login: candidate.login, text: candidate.text, reason, detail, ageMs: Date.now() - candidate.createdAt });
    this.note("invalidated", `${reason}: ${detail}`, candidate.slot, candidate.text, candidate.intent);
  }

  private validCandidates(now: number): number {
    return this.buffer.all().filter((c) => c.expiresAt > now).length;
  }

  // --- generation ------------------------------------------------------------------------------------

  /**
   * Whether a batch is worth making. Distinct from whether a message may be
   * sent: this is about spending a model call, and the room's semantics are
   * allowed to answer it in both modes — in strict they change the batch's
   * aim rather than cancelling it, which is what `avoid` carries.
   */
  private generationWarrant(now: number): { ok: boolean; reason: string | null } {
    if (this.room.size === 0) return { ok: false, reason: "no chat read yet" };
    if (this.activeChatters() < this.store.minChatters) return { ok: false, reason: "not enough people in chat" };
    if (this.provider.isRateLimited()) return { ok: false, reason: this.provider.holdReason?.() ?? "provider holding" };
    if (this.store.cadenceMode === "strict") return { ok: true, reason: null };
    const assessment = this.roomAssessment(now);
    return assessment.active ? { ok: true, reason: null } : { ok: false, reason: assessment.hold ?? "nothing to respond to" };
  }

  /**
   * How low the buffer may run before a refill starts: enough candidates to
   * cover one slow model call at the configured cadence, never fewer than the
   * policy floor.
   */
  private refillDepth(): number {
    const { min, max } = this.intervalMs();
    const mean = (min + max) / 2;
    const p95 = this.metrics.totals().latencyP95Ms ?? 2_700;
    // At a long interval a second candidate already covers a model call; a
    // deeper buffer only ages. The policy floor applies to fast cadences.
    const floor = mean <= 4_000 ? BUFFER_POLICY.refillDepth : 1;
    return Math.max(floor, Math.ceil((p95 + 500) / mean));
  }

  /**
   * Review first refills on what reviewers have to choose from, not on what
   * the send clock needs, and writes nothing nobody is there to read.
   * Null when a batch is due.
   */
  private reviewGenerationHold(now: number): string | null {
    if (!this.reviewConfigured()) return "Review first needs the review page address and key";
    if (!this.review?.connected) return this.reviewHold(now);
    if (this.review.reviewers.length === 0) return "nobody has the review page open";
    if (this.buffer.size() >= REVIEW_POLICY.maxWaiting) return `${REVIEW_POLICY.maxWaiting} messages already waiting for review`;
    const waiting = this.buffer.all().filter((c) => c.review === "pending" && c.expiresAt > now).length;
    if (waiting >= REVIEW_POLICY.keepReady) return "enough messages waiting for review";
    return null;
  }

  /** How many plans the next batch should carry, from cadence and measured latency. */
  private batchSize(eligible: number): number {
    const { min, max } = this.intervalMs();
    const mean = (min + max) / 2;
    const p95 = this.metrics.totals().latencyP95Ms ?? 2_700;
    const wanted = Math.ceil((p95 + 1_000) / mean) + this.refillDepth();
    // A candidate is only worth generating if it will still be fresh when its
    // turn comes. At a long interval a batch of six would outlive its plans;
    // cap the batch at what the freshness budget can consume.
    const fresh = Math.max(2, Math.floor(BUFFER_POLICY.freshnessBudgetMs / mean));
    const floor = mean <= 4_000 ? BUFFER_POLICY.batchMin : 2;
    const bounded = Math.max(floor, Math.min(BUFFER_POLICY.batchMax, wanted, fresh));
    return Math.max(1, Math.min(bounded, eligible * 2));
  }

  // --- loop B: generation and refill ------------------------------------------------------------

  /**
   * Keep enough fresh valid candidates in the buffer that the send loop never
   * waits on the model. Single-flight: one refill request is in the air at a
   * time, however many times this is called and from wherever. A starved send
   * clock refocuses that one request rather than starting a dozen more.
   */
  private generationPass(trigger: string): void {
    if (!this.isRunning || this.generationInFlight) return;
    const now = Date.now();
    if (now - this.lastGenerationAt < BUFFER_POLICY.minGapMs) return;
    if (now - this.lastGenerationFailedAt < BUFFER_POLICY.failureBackoffMs) return;
    const depth = this.validCandidates(now);
    const starved = depth === 0 && now >= this.nextSendAt;
    if (this.reviewing()) {
      const hold = this.reviewGenerationHold(now);
      if (hold) {
        this.lastGenerationHold = hold;
        return;
      }
    } else if (!starved && depth > this.refillDepth()) return;
    const warrant = this.generationWarrant(now);
    if (!warrant.ok) {
      this.lastGenerationHold = warrant.reason;
      return;
    }
    const eligible = this.eligiblePersonas(now);
    if (eligible.length === 0) {
      this.lastGenerationHold = "no account is free to be planned for";
      return;
    }
    this.lastGenerationHold = null;
    this.generationInFlight = true;
    this.lastGenerationAt = now;
    this.metrics.recordRefill(starved ? "starved" : trigger);
    void this.generate(eligible)
      .catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.lastGenerationFailedAt = Date.now();
      })
      .finally(() => {
        this.generationInFlight = false;
        // Candidates just landed, or the call failed and the buffer is still
        // low. Either way the send loop should look now, not on its next tick.
        this.onChange();
      });
  }

  private async generate(eligible: PlanPersona[]): Promise<void> {
    const now = Date.now();
    const profile = this.activeProfile();
    // What the room has already covered. In strict cadence this is the whole
    // answer to a saturated beat: the batch is aimed elsewhere instead of
    // being cancelled, and the send clock never learns that anything happened.
    const avoid = this.roomAssessment(now).avoid;
    const plans = buildBatch({
      personas: eligible,
      room: this.room,
      stream: this.stream,
      profile,
      count: this.reviewing()
        ? Math.max(1, Math.min(this.batchSize(eligible.length), REVIEW_POLICY.maxWaiting - this.buffer.size()))
        : this.batchSize(eligible.length),
      realisedEmojiRate: this.metrics.recentEmojiRate(),
      intervalMs: (this.intervalMs().min + this.intervalMs().max) / 2,
      avoid,
      now,
    });
    if (plans.length === 0) return;
    if (this.store.cadenceMode === "strict" && wasRerouted(plans)) this.metrics.recordStrictReroute();

    const persistent = this.provider.supportsSessions?.() === true;
    const snapshot = !persistent || this.epoch.needsSnapshot;
    const since = snapshot
      ? { lines: this.room.snapshotLines(EPOCH_POLICY.snapshotLines), omitted: 0 }
      : this.room.eventsSince(this.modelSeenSeq, EPOCH_POLICY.deltaLines);
    const seenUpTo = this.room.cursor;

    const situation = [...new Set(plans.flatMap((p) => p.situation))];
    const wantsLexicon = plans.some((p) => p.act !== "plain" && p.act !== "question") && Math.random() < 0.5;
    const lexicon = wantsLexicon ? this.knowledge.relevant(situation, this.room.realLines(4)) : [];
    const own = this.room.ourRecent(6).map((l) => ({ login: l.login ?? l.author, text: l.text }));
    const user = buildBatchPrompt({
      mode: snapshot ? "snapshot" : "delta",
      channel: this.store.channel,
      room: this.room,
      stream: this.stream,
      lines: since.lines,
      omitted: since.omitted,
      plans,
      ownRecent: own,
      lexicon,
      emotes: this.room.observedEmotes().slice(0, 8).map((e) => e.code),
      now,
    });
    const system = this.knowledge.getSystemPrompt();

    this.modelCalls += 1;
    const result = await this.provider.generateBatch({ user, system, keepConversation: persistent, resetBefore: persistent && this.epoch.needsSnapshot });
    const promptTokens = result.tokens.input + result.tokens.cacheWrite + result.tokens.cacheRead;

    if (!result.ok || !result.text) {
      this.lastGenerationFailedAt = Date.now();
      this.metrics.recordBatch({ at: Date.now(), plans: plans.length, candidates: 0, valid: 0, latencyMs: result.latencyMs, tokens: result.tokens, ok: false });
      if (result.skipped !== true) this.lastError = result.message ?? result.error ?? "the model returned nothing";
      this.recorder.write({ kind: "batch", t: Date.now(), plans: plans.length, candidates: 0, valid: 0, latencyMs: result.latencyMs, tokens: result.tokens, epochTurn: this.epoch.turns, snapshot, ok: false, error: result.error ?? null });
      this.log({ at: Date.now(), outcome: "batch", slot: null, reason: `model call failed: ${result.message ?? result.error ?? "no reply"}`, intent: null, candidate: null, duplicateScore: null, promptTokens, calledModel: true });
      return;
    }

    // --- session epoch bookkeeping ---
    if (persistent) {
      const turns = result.session.turnsInSession;
      const restarted = turns === 1 && !snapshot;
      this.epoch.turns = turns ?? this.epoch.turns + 1;
      this.epoch.contextTokens = result.session.contextTokens ?? promptTokens;
      this.epoch.sessionId = result.session.sessionId;
      this.epoch.needsSnapshot =
        restarted ||
        this.epoch.contextTokens >= EPOCH_POLICY.contextTokenLimit ||
        this.epoch.turns >= EPOCH_POLICY.turnLimit;
      if (this.epoch.needsSnapshot && !restarted) this.epoch.resets += 1;
      if (restarted) this.epoch.resets += 1;
    }
    this.modelSeenSeq = seenUpTo;

    // --- intake ---
    const parsed = parseBatch(result.text, plans);
    const byId = new Map(plans.map((p) => [p.planId, p]));
    const known = new Set(this.room.observedEmotes().map((e) => e.code));
    const preferred = new Set(this.knowledge.getVocabulary().preferred);
    let valid = 0;
    const seenTexts = new Set<string>();
    for (const item of parsed.candidates) {
      const plan = byId.get(item.planId);
      if (!plan) continue;
      let text = tidy(item.text);
      const cleaned = this.knowledge.sanitise(text);
      if (cleaned.removed.length > 0) {
        text = cleaned.text;
        if (!text) {
          this.metrics.recordDrop("other");
          this.note("dropped", `excluded vocabulary: ${cleaned.removed.join(", ")}`, plan.slot, item.text);
          continue;
        }
      }
      text = text
        .split(/\s+/)
        .filter((token) => !(EMOTE_SHAPE.test(token) && !known.has(token) && !preferred.has(token)))
        .join(" ")
        .trim();
      text = this.controlEmoji(text, plan, this.memoryFor(plan.login));
      if (!text) {
        this.metrics.recordDrop("other");
        this.note("dropped", "nothing left after emote/emoji control", plan.slot, item.text);
        continue;
      }
      const key = text.toLowerCase();
      if (seenTexts.has(key)) {
        this.metrics.recordDrop("duplicate");
        this.note("dropped", "duplicate inside the batch", plan.slot, text);
        continue;
      }
      if (overLength(text, plan)) {
        this.metrics.recordDrop("over-length");
        this.note("dropped", `over-composed: ${text.split(/\s+/).length} words against a ${plan.lengthClass} plan`, plan.slot, text);
        continue;
      }
      if (plan.emoteOnly && EMOTE_SHAPE.test(text.split(/\s+/)[0] ?? "") === false) {
        // An emote-only plan that came back as words is still a fine line; keep it.
      }
      seenTexts.add(key);
      const intent = deriveIntent(text, plan);
      const candidate = this.buffer.add(plan, text, intent, Date.now());
      if (this.reviewing()) {
        // The reviewer's window replaces the plan's own freshness; the
        // semantic invalidation rules still withdraw it if chat moves on.
        candidate.review = "pending";
        candidate.expiresAt = candidate.createdAt + this.store.reviewWaitSeconds * 1000;
      }
      valid += 1;
    }

    this.metrics.recordBatch({ at: Date.now(), plans: plans.length, candidates: parsed.candidates.length, valid, latencyMs: result.latencyMs, tokens: result.tokens, ok: true });
    this.recorder.write({
      kind: "batch",
      t: Date.now(),
      plans: plans.length,
      candidates: parsed.candidates.length,
      valid,
      latencyMs: result.latencyMs,
      tokens: result.tokens,
      epochTurn: this.epoch.turns,
      snapshot,
      ok: true,
      error: parsed.error,
    });
    this.log({
      at: Date.now(),
      outcome: "batch",
      slot: null,
      reason: `${plans.length} plans → ${parsed.candidates.length} candidates, ${valid} kept${parsed.declined > 0 ? `, ${parsed.declined} declined` : ""}${parsed.missing.length > 0 ? `, ${parsed.missing.length} missing` : ""}; ${snapshot ? "snapshot" : "delta"} turn ${this.epoch.turns}, ${promptTokens} prompt tokens, ${result.latencyMs} ms`,
      intent: null,
      candidate: null,
      duplicateScore: null,
      promptTokens,
      calledModel: true,
    });
  }

  // --- dispatch -----------------------------------------------------------------------------------------

  private hold(hold: Hold, retryMs: number): void {
    const { reason, kind } = hold;
    this.holds[reason] = (this.holds[reason] ?? 0) + 1;
    const now = Date.now();
    // Re-test on a cadence that fits the reason rather than spinning the send
    // loop against a condition that cannot change in twenty milliseconds.
    this.nextSendAt = Math.max(this.nextSendAt, now + retryMs);
    if (reason !== this.lastHold || now - this.lastHoldLoggedAt > 5_000) {
      this.lastHold = reason;
      this.lastHoldKind = kind;
      this.lastHoldLoggedAt = now;
      if (kind === "semantic") this.metrics.recordSemanticHold(reason);
      this.recorder.write({
        kind: "hold",
        t: now,
        reason,
        holdKind: kind,
        queueValid: this.validCandidates(now),
        refillInFlight: this.generationInFlight,
      });
      this.note("hold", reason);
    } else {
      this.lastHoldKind = kind;
    }
  }

  private clearHold(): void {
    this.lastHold = null;
    this.lastHoldKind = null;
  }

  /**
   * The hard blockers. Platform, account and application constraints, in both
   * modes. Strict cadence is a production target, not permission to ignore
   * Twitch: nothing here is semantic, and nothing semantic belongs here.
   */
  private sendBlocker(now: number): Hold | null {
    if (!this.store.autoModeEnabled) return { reason: "auto mode is off", kind: "config" };
    if (this.store.slots.length === 0) return { reason: "no account slots are set up", kind: "config" };
    if (this.sendableSlots.size === 0) return { reason: "no slot is signed in to Twitch", kind: "platform" };
    if (this.room.size === 0) return { reason: "no chat read yet", kind: "platform" };
    if (this.reviewing() && !this.reviewConfigured()) {
      return { reason: "Review first needs the review page address and key", kind: "config" };
    }
    if (this.activeChatters() < this.store.minChatters) {
      return { reason: `waiting for people in chat (${this.activeChatters()} of ${this.store.minChatters})`, kind: "config" };
    }
    // The provider only blocks sending when it has also left us with nothing
    // to send: candidates already in the buffer are still perfectly good.
    if (this.provider.isRateLimited() && this.validCandidates(now) === 0) {
      return { reason: this.provider.holdReason?.() ?? "the provider is unavailable", kind: "platform" };
    }
    return null;
  }

  // --- loop C: the room send clock ---------------------------------------------------------------

  /**
   * Dispatch one message per configured interval, across the whole fleet.
   *
   * This is the only loop the operator's Min/Max interval controls, and the
   * only place a message is chosen. It never generates, never scrapes and
   * never waits: if the buffer is dry it says so, asks for a refill and comes
   * straight back.
   */
  private sendPass(): void {
    if (!this.isRunning || this.dispatchInFlight) return;
    const now = Date.now();
    if (now < this.nextSendAt) return;

    const blocked = this.sendBlocker(now);
    if (blocked) {
      this.hold(blocked, blocked.kind === "config" ? RETRY_MS.config : RETRY_MS.platform);
      return;
    }

    // The one semantic gate, and it exists in exactly one mode. Adaptive
    // cadence is allowed to decide the room does not want another line;
    // strict cadence has already turned the same finding into a different
    // batch, upstream, and the clock keeps running.
    if (this.store.cadenceMode === "adaptive") {
      const assessment = this.roomAssessment(now);
      if (!assessment.active) {
        this.hold({ reason: assessment.hold ?? "nothing to respond to", kind: "semantic" }, RETRY_MS.semantic);
        return;
      }
    }

    if (this.reviewing()) {
      const ready = this.buffer.all().some((c) => c.review === "approved" && c.expiresAt > now);
      if (!ready) {
        // Not starvation: the send clock is waiting on people, not the model.
        this.generationPass("review");
        this.hold({ reason: this.reviewHold(now), kind: "starved" }, RETRY_MS.account);
        return;
      }
    } else if (this.validCandidates(now) === 0) {
      this.beginStarvation(now);
      this.generationPass("starved");
      this.hold(
        { reason: this.generationInFlight ? "waiting for candidates" : "no candidates ready", kind: "starved" },
        RETRY_MS.starved,
      );
      return;
    }

    const candidate = this.buffer.pick({ now, room: this.room, canSend: (slot) => this.canSend(slot, now), approvedOnly: this.reviewing() });
    if (!candidate) {
      const reasons = this.store.slots
        .filter((slot) => this.sendableSlots.has(slot))
        .map((slot) => this.availability.get(slot)?.reason ?? (this.overBudget(slot, now) ? "at the 30s budget" : "in its own cooldown"));
      this.hold({ reason: `no account can send (${[...new Set(reasons)].join("; ")})`, kind: "account" }, RETRY_MS.account);
      return;
    }

    this.endStarvation(now);
    this.clearHold();
    this.metrics.recordSendAttempt();
    this.dispatchInFlight = true;
    void this.dispatch(candidate)
      .catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        this.dispatchInFlight = false;
      });
  }

  /** The send clock found the buffer empty. Counted once per episode, not per retry. */
  private beginStarvation(now: number): void {
    if (this.starvingSince !== null) return;
    this.starvingSince = now;
    this.metrics.recordStarvation();
  }

  private endStarvation(now: number): void {
    if (this.starvingSince === null) return;
    this.metrics.recordStarvationEnd(now - this.starvingSince);
    this.starvingSince = null;
  }

  /**
   * How early the send loop must start so the message *lands* on its target.
   * The operator asked for a gap between messages, not between decisions;
   * probing the composer and typing into it takes a measurable few hundred
   * milliseconds and belongs inside the interval, not on top of it.
   *
   * Capped at the interval floor, which is the largest lead that can never
   * pull the next attempt earlier than the message that just landed. Capping
   * it lower — half the floor was the first attempt — silently puts the rest
   * of a slow composer back on top of every gap: a 900 ms composer against a
   * 1-2 s setting measured 1.93 s mean instead of 1.5 s.
   */
  private dispatchLeadMs(): number {
    return this.metrics.dispatchLeadMs(this.intervalMs().min);
  }

  /**
   * Arm the clock from a message that landed.
   *
   * The anchor is the landed message and nothing else: not the start of the
   * turn, not the start of generation, not the start of composer probing.
   * Generation happens ahead of time through the buffer, so none of it is
   * inside the gap the operator asked for.
   */
  private armSendClock(landedAt: number): void {
    const { min, max } = this.intervalMs();
    const interval = min + Math.random() * (max - min);
    this.sendTargetAt = landedAt + interval;
    this.nextSendAt = Math.max(landedAt + SEND_TICK_MIN_MS, this.sendTargetAt - this.dispatchLeadMs());
  }

  /** The safety nets, the send, the verification, the re-arm. */
  private async dispatch(candidate: Candidate): Promise<void> {
    const startedAt = Date.now();
    // The landing time this turn was aimed at, before the clock is re-armed.
    const targetAt = this.sendTargetAt;
    this.lastDispatchStartedAt = startedAt;
    const plan = candidate.plan;
    const message = candidate.text;
    this.buffer.remove(candidate.id);

    // Safety nets. The buffer already pruned on this tick; these are the
    // checks that depend on this exact moment.
    if (isQuestion(message)) {
      const primary = primaryConcept(message);
      const answered = primary ? this.stream.answers([primary]) : null;
      if (answered) {
        this.dropped += 1;
        this.metrics.recordDrop("other");
        this.note("dropped", `asks what the streamer already established (${answered.subject} = ${answered.value})`, plan.slot, message, candidate.intent);
        // The clock is not re-armed: the turn never happened, and the next
        // pass should take another candidate immediately.
        this.nextSendAt = Date.now() + SEND_TICK_MIN_MS;
        return;
      }
    }
    const verdict = this.room.isDuplicate(message, candidate.intent, { pileOn: plan.act === "echo" });
    if (verdict.duplicate) {
      this.dropped += 1;
      this.metrics.recordDrop(verdict.level === "paraphrase" || verdict.level === "semantic" ? "semantic-duplicate" : "duplicate");
      this.note("dropped", `${verdict.level} duplicate of "${verdict.against ?? ""}"`, plan.slot, message, candidate.intent, verdict.score);
      this.nextSendAt = Date.now() + SEND_TICK_MIN_MS;
      return;
    }

    // Claimed synchronously, so nothing else can pass the same check.
    const claimId = this.room.claim(message, candidate.intent, plan.slot, plan.login, plan.planId, plan.anchorId);
    const result = await this.views.injectMessage(plan.slot, message, { gateWaitMs: DISPATCH_GATE_WAIT_MS });
    const now = Date.now();

    if (!result.sent) {
      this.room.release(claimId);
      this.blocked += 1;
      this.lastBlockReason = result.reason ?? "Twitch rejected the message";
      this.lastError = this.lastBlockReason;
      const cooldown = /slow mode — (\d+)s/.exec(result.reason ?? "");
      this.availability.set(plan.slot, {
        ready: false,
        reason: this.lastBlockReason,
        checkedAt: now,
        cooldownUntil: cooldown ? now + Number(cooldown[1]) * 1000 : now + 2_000,
      });
      // Posting the wrong text is worse than posting nothing: quarantine.
      if (/differs from the candidate|held .* when the message was about to be sent/i.test(this.lastBlockReason)) {
        this.integrityErrors += 1;
        this.quarantineUntil.set(plan.slot, now + INTEGRITY_QUARANTINE_MS);
        this.views.resetComposer?.(plan.slot);
        this.recorder.write({ kind: "integrity", t: now, outcome: "blocked", login: plan.login, expected: message, actual: this.lastBlockReason, messageId: null });
      }
      this.metrics.recordBlocked(this.lastBlockReason);
      this.note("blocked", this.lastBlockReason, plan.slot, message, candidate.intent, verdict.score);
      // The room clock is not re-armed: nothing landed, so the target the
      // operator asked for still stands and the next pass tries another
      // account against it rather than pushing the cadence out by a failure.
      this.nextSendAt = now + RETRY_MS.account;
      return;
    }

    // --- landed ---
    this.lastBlockReason = null;
    this.recordSend(plan.slot, now);
    this.sent += 1;
    this.lastSentAt = now;
    this.lastMessage = message;
    this.lastError = null;
    this.recordHistory(claimId, now, plan.slot, plan.login, message);
    this.availability.set(plan.slot, { ready: true, reason: null, checkedAt: now, cooldownUntil: 0 });

    // The room clock, anchored on the message that just landed.
    this.metrics.recordDispatchMs(now - startedAt);
    this.armSendClock(now);
    // A send drains the buffer; that is a reason to refill, not a reason to
    // wait for the next heartbeat to notice.
    this.generationPass("sent");

    const memory = this.memoryFor(plan.login);
    const style = styleOf(message, new Set(this.room.observedEmotes().map((e) => e.code)));
    const slang = this.slangIn(message);
    const topic = this.room.topics(1)[0]?.term ?? null;
    remember(memory, message, { casing: plan.casing, lengthClass: plan.lengthClass, emoji: style.emoji }, plan.act, topic, slang, now);
    this.metrics.recordSent({
      at: now,
      slot: plan.slot,
      identity: plan.login,
      text: message,
      style,
      intent: candidate.intent,
      act: plan.act,
      target: plan.target,
      phase: plan.phase,
      slang,
      topic,
      candidateAgeMs: now - candidate.createdAt,
    });
    this.recorder.write({
      kind: "sent",
      t: now,
      slot: plan.slot,
      identity: plan.login,
      text: message,
      act: plan.act,
      intent: candidate.intent,
      target: plan.target,
      phase: plan.phase,
      lengthClass: plan.lengthClass,
      casing: plan.casing,
      planId: plan.planId,
      anchorId: plan.anchorId,
      candidateAgeMs: now - candidate.createdAt,
      dispatchMs: now - startedAt,
      queueValid: this.validCandidates(now),
      // How late this landed against the target the clock set after the last
      // message. Buffer depth and this number together say whether the batch
      // size and refill threshold are right.
      targetErrorMs: targetAt === 0 ? undefined : Math.round(now - targetAt),
    });
    this.log({
      at: now,
      outcome: "sent",
      slot: plan.slot,
      reason: `${plan.act}/${plan.lengthClass}/${plan.casing}; candidate ${Math.round((now - candidate.createdAt) / 1000)}s old; ${result.shown === false ? "pane held back; " : ""}${this.validCandidates(now)} left in buffer`,
      intent: candidate.intent,
      candidate: message,
      duplicateScore: verdict.score,
      promptTokens: null,
      calledModel: false,
    });
  }

  // --- helpers ----------------------------------------------------------------------------------------------

  /**
   * Distribution-aware emoji control.
   *
   * Three passes, hardest first. A glyph this room does not type goes whatever
   * the plan said; then the same visual reaction on this persona's consecutive
   * messages; then emoji against a no-emoji plan, while our realised rate runs
   * above the reference.
   */
  private controlEmoji(message: string, plan: MessagePlan, memory: PersonaMemory): string {
    // Unconditional: no plan and no budget makes an out-of-distribution glyph
    // something a person types here.
    const text = message
      .replace(EMOJI_SEQUENCE, (glyph) => (CHAT_EMOJI.has(glyph.replace(/\uFE0F/gu, "")) ? glyph : ""))
      .replace(/\s+/g, " ")
      .trim();
    const used = text.match(EMOJI);
    if (!used) return text;
    const lastTwo = memory.lastMessages.slice(-2).map((m) => m.text).join(" ");
    const repeated = new Set(used.filter((glyph) => lastTwo.includes(glyph)));
    const rate = this.metrics.recentEmojiRate();
    const reference = this.activeProfile().metrics.emoji / 100;
    const overBudget = plan.emoji === "none" && rate !== null && rate > reference * 1.5;
    if (repeated.size === 0 && !overBudget) return text;
    return text
      .replace(EMOJI, (glyph) => (overBudget || repeated.has(glyph) ? "" : glyph))
      .replace(/\s+/g, " ")
      .trim();
  }

  private slangIn(message: string): string[] {
    const vocabulary = this.knowledge.getVocabulary();
    const words = new Set(
      message.toLowerCase().replace(/([a-z])\1{2,}/g, "$1").split(/[^a-z0-9']+/).filter(Boolean),
    );
    const tokens = [...vocabulary.preferred, ...vocabulary.uncommon]
      .map((t) => t.toLowerCase().replace(/([a-z])\1{2,}/g, "$1"))
      .filter((t) => /^[a-z0-9']+$/.test(t) && t.length > 1);
    return tokens.filter((t) => words.has(t));
  }

  /** Rolling turn cost, for the panel. */
  public expectedTurnMs(): number {
    return this.metrics.totals().latencyP50Ms ?? 0;
  }
}

/** Twitch caps a message at 500 characters and drops newlines. */
function tidy(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“‘]+|["'”’]+$/g, "")
    .trim()
    .slice(0, 500);
}

export { isQuestion, percentile, EPOCH_POLICY as epochPolicy };
