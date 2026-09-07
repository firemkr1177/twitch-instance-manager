import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ViewManager } from "./views";
import { Store } from "./store";
import { KnowledgeBase } from "./knowledge";
import { Room, isQuestion, primaryConcept, type RoomMessage } from "./room";
import {
  describeHabits,
  describePersona,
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
  OPPORTUNITY_THRESHOLD,
  buildPlan,
  deriveIntent,
  overLength,
  planBrief,
  scoreOpportunity,
  type MessagePlan,
  type Opportunity,
  type Relation,
} from "./plan";
import { Metrics, styleOf } from "./metrics";
import { SessionRecorder } from "./recorder";
import type { BotDecision, BotStatus } from "../shared/types";

/**
 * Auto mode.
 *
 * The room decides, not the accounts. One tick looks at one shared room and
 * one shared view of the stream, asks whether there is an *opportunity* to say
 * anything, and only then picks one persona, builds a local plan for the kind
 * of message that fits, and makes at most one model call for the wording.
 *
 * Everything cheap happens before the expensive call. A timer expiring is a
 * reason to consider a message, never a reason to manufacture one.
 */

export interface CommentSource {
  generateComment(prompt: string, systemPrompt?: string): Promise<string | null>;
  isRateLimited(): boolean;
  holdReason?(): string | null;
}

/** Chatters only count towards the minimum while they are still talking. */
const ACTIVITY_WINDOW_MS = 5 * 60 * 1000;

const TICK_FLOOR_MS = 400;
const TICK_CEILING_MS = 2000;
const PER_ACCOUNT_TICK_MS = 250;

/**
 * Twitch's own ceiling for an ordinary account is 20 messages in 30 seconds;
 * crossing it earns a global chat suspension, not a dropped message. The
 * budget below sits under it so no interval setting can walk an account into
 * one: the setting controls pacing, this controls survival.
 */
const SEND_BUDGET = 18;
const SEND_WINDOW_MS = 30_000;

/** A configured interval this short means the operator wants a busy room. */
const FAST_INTERVAL_MS = 3000;

/** How often stream metadata is re-read while auto mode runs. */
const META_REFRESH_MS = 60_000;

/**
 * How long the pre-flight check waits for a chat view that has not finished
 * mounting its composer. Short, because this runs before the model call on
 * every turn; the send itself waits longer, by which point the turn is already
 * paid for.
 */
const GATE_WAIT_MS = 1500;

/**
 * The floor between one account's messages, whatever the arithmetic says.
 *
 * Intervals are measured from the moment a turn starts rather than the moment
 * its message lands, so generating and sending do not pile on top of the gap
 * the operator asked for. That subtraction can put the next slot in the past
 * after a slow turn, which would fire it immediately; this is what stops the
 * catch-up from becoming a burst.
 */
const REARM_FLOOR_MS = 1200;

const DECISION_LOG_LIMIT = 20;
const DEBUG = process.env.CHATTER_DEBUG === "1";

/** Matches emoji so their use can be controlled locally. */
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu;

/** Looks like a channel emote code: lowercase prefix then a capital. */
const EMOTE_SHAPE = /^[a-z0-9]{2,}[A-Z][A-Za-z0-9]*$/;

/**
 * How the model declines to speak. Silence is a legitimate output — a viewer
 * reads far more than they type — so a turn that produces one of these is a
 * success, not a failure, and must not be posted.
 */
const DECLINED = /^[([]?\s*(nothing|no message|nothing to say|silence|skip|pass)\s*[)\]]?[.!]?$/i;

/** Labels an older prompt format taught the model; stripped if they come back. */
const LEGACY_INTENTS = new Set([
  "greet", "welcome_back", "acknowledge", "react", "hype", "disbelief", "joke", "tease",
  "observation", "ask_streamer", "ask_chat", "reply_to_viewer", "agree", "disagree", "callback",
  "emote_reaction", "topic_change", "request", "other",
]);

const ENERGY_BRIEF: Record<string, string> = {
  quiet: "only a couple of people are talking, so this is a conversation rather than a crowd; messages get read and replied to",
  steady: "a normal conversational pace",
  busy: "moving fast; a few words at most gets read",
  chaotic: "a wall of messages; one or two words, an emote, or nothing",
};

export class BotManager {
  private room: Room;
  private stream: StreamState;
  private tickTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private turnInFlight = false;

  private ownLogins = new Set<string>();
  private slotLogins = new Map<number, string>();
  private sendableSlots = new Set<number>();

  private lastSentAt: number | null = null;
  private nextEligibleAt = 0;
  private slotNextAt = new Map<number, number>();
  private slotMisses = new Map<number, number>();
  /** When each slot sent, newest last, trimmed to the rate window. */
  private slotSendLog = new Map<number, number[]>();
  private inFlight = new Set<number>();
  private consecutiveMisses = 0;
  private turnDurations: number[] = [];
  private lastBlockReason: string | null = null;
  private recentPosts: { slot: number; text: string }[] = [];
  private relationStep = 0;
  private closeQuota = 2;
  /** The event a burst turn was spent on, so one spike buys one burst. */
  private burstSpentOnEvent: number | null = null;

  private sent = 0;
  private blocked = 0;
  private skipped = 0;
  private quiet = 0;
  private cheapSkips = 0;
  private modelCalls = 0;
  private lastMessage: string | null = null;
  private lastError: string | null = null;
  private decisions: BotDecision[] = [];
  private lastOpportunity: Opportunity | null = null;
  private lastMetaAt = 0;
  private metaInFlight = false;

  private knowledge = new KnowledgeBase();
  private profiles = new ProfileLibrary();
  private metrics = new Metrics();
  private recorder: SessionRecorder;
  /** Per-account identity state, keyed by login. */
  private moods = new Map<string, SessionMood>();
  private memories = new Map<string, PersonaMemory>();

  constructor(
    private views: ViewManager,
    private store: Store,
    private claude: CommentSource,
    private readonly onChange: () => void,
  ) {
    const channel = store.channel.trim().toLowerCase();
    this.room = new Room(channel);
    this.stream = new StreamState(channel);
    this.recorder = new SessionRecorder(
      join(this.userDataDirectory(), "sessions"),
      this.store.recordSessions ?? false,
    );
  }

  private userDataDirectory(): string {
    try {
      // Lazily required so the offline harness can run without Electron.
      const electron = require("electron") as { app?: { getPath(name: string): string } };
      return electron.app?.getPath("userData") ?? join(process.cwd(), ".tim");
    } catch {
      return join(process.cwd(), ".tim");
    }
  }

  // --- lifecycle ---------------------------------------------------------------------

  public start() {
    if (this.isRunning) return;
    this.isRunning = true;
    const channel = this.store.channel.trim().toLowerCase();
    this.room = new Room(channel);
    this.stream = new StreamState(channel);
    this.loadEmotes(channel);
    this.nextEligibleAt = 0;
    this.lastMetaAt = 0;
    this.burstSpentOnEvent = null;
    this.moods.clear();
    this.memories.clear();
    this.recorder.setEnabled(this.store.recordSessions ?? false);
    this.recorder.open(channel);
    this.attachTranscript();
    this.seedSlotSchedule();
    this.scheduleTick();
  }

  public stop() {
    this.isRunning = false;
    if (this.tickTimer) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    this.stream.stop();
    this.saveEmotes(this.store.channel.trim().toLowerCase());
  }

  private attachTranscript(): void {
    const file = this.store.transcriptFile ?? process.env.CHATTER_TRANSCRIPT_FILE ?? null;
    if (!file) {
      this.stream.attachTranscript(null);
      return;
    }
    const inner = new FileTailTranscript(file);
    // A spoken line is an event for the room as well as a fact source.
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

  /** Emotes seen in a previous session are seeded, and revalidated by being seen again. */
  private loadEmotes(channel: string): void {
    try {
      const file = this.emoteFile(channel);
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { code: string; count: number; lastSeenAt: number }[];
      if (Array.isArray(parsed)) {
        this.room.seedEmotes(parsed.filter((e) => typeof e.code === "string").slice(0, 60));
      }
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

  private seedSlotSchedule(): void {
    const slots = this.store.slots;
    const min = Math.max(1, this.store.minInterval) * 1000;
    const max = Math.max(min, this.store.maxInterval * 1000);
    const window = min + (max - min) / 2;
    this.slotNextAt.clear();
    this.slotMisses.clear();
    slots.forEach((slot, index) => {
      this.slotNextAt.set(slot, Date.now() + (slots.length > 0 ? (index / slots.length) * window : 0));
    });
  }

  private tickDelay(): number {
    if (this.store.perAccountIntervals) return PER_ACCOUNT_TICK_MS;
    const third = (Math.max(1, this.store.minInterval) * 1000) / 3;
    return Math.min(TICK_CEILING_MS, Math.max(TICK_FLOOR_MS, third));
  }

  private scheduleTick(): void {
    if (!this.isRunning) return;
    this.tickTimer = setTimeout(() => {
      void this.tick().finally(() => this.scheduleTick());
    }, this.tickDelay());
  }

  public rescheduleForMode(): void {
    if (!this.isRunning) return;
    if (this.store.perAccountIntervals) this.seedSlotSchedule();
    else this.nextEligibleAt = Date.now();
    this.onChange();
  }

  public refresh() {
    const channel = this.store.channel.trim().toLowerCase();
    this.room.setBroadcaster(channel);
    this.stream.setChannel(channel);
    if (this.isRunning && this.store.perAccountIntervals) {
      const min = Math.max(1, this.store.minInterval) * 1000;
      for (const slot of this.store.slots) {
        if (!this.slotNextAt.has(slot)) this.slotNextAt.set(slot, Date.now() + Math.random() * min);
      }
    }
    if (this.store.autoModeEnabled) {
      if (!this.isRunning) this.start();
    } else if (this.isRunning) {
      this.stop();
    }
  }

  public setAccounts(accounts: { slot: number; login: string | null }[]): void {
    this.ownLogins = new Set(
      accounts
        .map((account) => account.login)
        .filter((login): login is string => login !== null)
        .map((login) => login.toLowerCase()),
    );
    this.slotLogins = new Map(
      accounts.filter((account) => account.login !== null).map((account) => [account.slot, account.login as string]),
    );
    this.sendableSlots = new Set(accounts.filter((account) => account.login !== null).map((account) => account.slot));
  }

  public activeChatters(): number {
    return this.room.activeChatters(ACTIVITY_WINDOW_MS);
  }

  // --- identity ----------------------------------------------------------------------

  /** The persona for a slot, keyed by its login when one is known. */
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
    return this.profiles.select(this.stream.metadata().category, this.room.energy());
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
      skippedRepeats: this.skipped,
      stayedQuiet: this.quiet,
      cheapSkips: this.cheapSkips,
      modelCalls: this.modelCalls,
      knowledge: this.knowledgeSummary(),
      lastSentAt: this.lastSentAt,
      lastMessage: this.lastMessage,
      recentMessages: this.recentPosts.slice(-5),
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
      opportunity: this.lastOpportunity,
      realised: this.metrics.report(profile),
    };
  }

  private knowledgeSummary(): string {
    const status = this.knowledge.getStatus();
    if (!status.ok) return "Knowledge base not found — using built-in rules only.";
    const vocabulary = this.knowledge.getVocabulary();
    const parts = [
      `${status.profile} profile`,
      `${status.loaded.length} files`,
      `~${status.approxTokens.toLocaleString()} system tokens`,
      `${status.lexiconEntries} lexicon entries`,
      `${vocabulary.excluded.length} excluded terms`,
    ];
    if (status.missing.length > 0) parts.push(`missing: ${status.missing.join(", ")}`);
    return parts.join(", ");
  }

  private holdReason(): string | null {
    if (!this.store.autoModeEnabled) return "Auto Mode is off.";
    if (this.store.slots.length === 0) return "No account slots are set up.";
    const sendable = this.store.slots.filter((slot) => this.sendableSlots.has(slot));
    if (sendable.length === 0) return "No slot is signed in to Twitch — sign in from the account banner.";
    if (this.claude.isRateLimited()) {
      return this.claude.holdReason?.() ?? "Claude usage limit reached; waiting for the reset.";
    }
    const names = this.room.activeChatterNames(ACTIVITY_WINDOW_MS);
    if (names.length < this.store.minChatters) {
      const who = names.length > 0 ? ` — counting ${names.join(", ")}` : "";
      return `Waiting for people in chat (${names.length} of ${this.store.minChatters})${who}.`;
    }
    if (this.room.size === 0) return "No chat messages read yet.";
    if (this.lastBlockReason) return "Waiting on Twitch — " + this.lastBlockReason + ".";
    return null;
  }

  /** Every decision this session, for offline analysis. Bounded. */
  private allDecisions: BotDecision[] = [];

  private log(decision: BotDecision): void {
    this.decisions.push(decision);
    if (this.decisions.length > DECISION_LOG_LIMIT) this.decisions = this.decisions.slice(-DECISION_LOG_LIMIT);
    this.allDecisions.push(decision);
    if (this.allDecisions.length > 5000) this.allDecisions = this.allDecisions.slice(-5000);
    if (decision.outcome !== "sent") {
      this.recorder.write({ kind: "decision", t: decision.at, outcome: decision.outcome, reason: decision.reason, candidate: decision.candidate });
    }
    if (DEBUG) {
      const parts = [`[auto] ${decision.outcome}`];
      if (decision.slot !== null) parts.push(`slot ${decision.slot}`);
      if (decision.intent) parts.push(`intent ${decision.intent}`);
      if (decision.candidate) parts.push(`"${decision.candidate}"`);
      if (decision.duplicateScore !== null) parts.push(`dup ${decision.duplicateScore.toFixed(2)}`);
      if (decision.promptTokens !== null) parts.push(`${decision.promptTokens} tok`);
      parts.push(`— ${decision.reason}`);
      console.log(parts.join(" | "));
    }
    this.onChange();
  }

  private skip(reason: string, calledModel = false): void {
    if (!calledModel) {
      this.cheapSkips += 1;
      this.metrics.recordCheapSkip();
    }
    this.log({
      at: Date.now(),
      outcome: "silence",
      slot: null,
      reason,
      intent: null,
      candidate: null,
      duplicateScore: null,
      promptTokens: null,
      calledModel,
    });
  }

  /** Walks close -> close (-> close) -> moderate -> loose, then starts over. */
  private nextRelation(): Relation {
    if (this.relationStep < this.closeQuota) {
      this.relationStep += 1;
      return "close";
    }
    if (this.relationStep === this.closeQuota) {
      this.relationStep += 1;
      return "moderate";
    }
    this.relationStep = 0;
    this.closeQuota = 2 + Math.floor(Math.random() * 2);
    return "loose";
  }

  // --- input -----------------------------------------------------------------------------

  /** Reads the live chat DOM into the shared room and forwards new lines. */
  private async pollChat(): Promise<number> {
    const rows = await this.views.readChat(30);
    if (rows.length === 0) return 0;
    const added = this.room.ingestDetailed(rows, this.ownLogins);
    for (const line of added) this.absorb(line);
    return added.length;
  }

  private absorb(line: RoomMessage): void {
    this.stream.ingestChatLine(line.text, line.speaker, line.at);
    this.recorder.write({
      kind: "chat",
      t: line.at,
      author: line.author,
      text: line.text,
      role: line.speaker,
      ours: line.speaker === "us",
      emotes: line.emotes,
    });
    if (line.speaker === "viewer") {
      // A mention of one of our accounts is remembered by that account.
      for (const match of line.text.matchAll(/@([A-Za-z0-9_]{3,25})/g)) {
        const login = (match[1] ?? "").toLowerCase();
        if (this.ownLogins.has(login)) this.memoryFor(login).mentionedBy = { who: line.author, at: line.at };
      }
    }
  }

  /** Re-reads title/category/liveness now and then. Never awaited by a turn. */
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

  // --- selection ---------------------------------------------------------------------------

  private eligible(): Persona[] {
    const now = Date.now();
    const sendable = this.store.slots.filter((slot) => this.sendableSlots.has(slot));
    const spacing = Math.max(1, this.store.minInterval) * 1000 * Math.max(1, sendable.length - 1);
    const ready = sendable.filter((slot) => {
      const last = this.room.lastSpokeAt(slot);
      return last === null || now - last >= spacing;
    });
    if (ready.length > 0) return ready.map((slot) => this.personaForSlot(slot));
    const fallback = [...sendable].sort(
      (a, b) => (this.room.lastSpokeAt(a) ?? 0) - (this.room.lastSpokeAt(b) ?? 0),
    );
    return fallback.length > 0 ? [this.personaForSlot(fallback[0] as number)] : [];
  }

  /** Weighted pick, biased by how talkative the persona is and how long they have been quiet. */
  private select(candidates: Persona[]): Persona | null {
    if (candidates.length === 0) return null;
    const now = Date.now();
    const weights = candidates.map((persona) => {
      const last = this.room.lastSpokeAt(persona.slot);
      const idle = last === null ? 5 : Math.min(5, (now - last) / 60_000);
      const mentioned = this.room.mentionedRecently(persona.identity, 2 * 60_000, now) ? 2 : 1;
      return (persona.talkFrequency + 0.2) * (1 + idle) * mentioned;
    });
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let roll = Math.random() * total;
    for (let i = 0; i < candidates.length; i += 1) {
      roll -= weights[i] ?? 0;
      if (roll <= 0) return candidates[i] ?? null;
    }
    return candidates[candidates.length - 1] ?? null;
  }

  // --- ticks ---------------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.isRunning) return;
    if (this.store.perAccountIntervals) {
      this.tickPerAccount();
      return;
    }
    if (this.turnInFlight) return;
    this.turnInFlight = true;
    try {
      await this.runTurn(null);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.turnInFlight = false;
    }
  }

  /**
   * Per-account timers, one generation at a time.
   *
   * Each account keeps its own clock, but generation is serialised through
   * the shared room: several agents independently reasoning about the same
   * moment is the failure this whole design exists to prevent, and running
   * three prompts in parallel reintroduced it through concurrency. A spike
   * allows a second, reflex-only turn, still coordinated through the room.
   */
  private tickPerAccount(): void {
    const now = Date.now();
    const capacity = this.concurrency(now) - this.inFlight.size;
    if (capacity <= 0) return;

    const due = this.store.slots.filter(
      (slot) =>
        this.sendableSlots.has(slot) &&
        !this.inFlight.has(slot) &&
        !this.overBudget(slot, now) &&
        (this.slotNextAt.get(slot) ?? 0) <= now,
    );
    if (due.length === 0) return;
    due.sort((a, b) => (this.slotNextAt.get(a) ?? 0) - (this.slotNextAt.get(b) ?? 0));

    for (const slot of due.slice(0, capacity)) {
      this.inFlight.add(slot);
      void this.runTurn(slot)
        .catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        })
        .finally(() => {
          this.inFlight.delete(slot);
        });
    }
  }

  /**
   * How many generations may be in flight at once.
   *
   * One, because several agents reasoning about the same moment in parallel is
   * the failure this design exists to prevent. Two once the operator asks for a
   * room faster than a single serialised turn can produce — a turn costs a
   * generation plus a send, so at a sub-3s interval with a real fleet the
   * setting is otherwise unreachable no matter what it says. A spike still buys
   * one more on top.
   */
  private concurrency(now: number): number {
    const fast = Math.max(1, this.store.minInterval) * 1000 < FAST_INTERVAL_MS;
    const fleet = this.store.slots.filter((slot) => this.sendableSlots.has(slot)).length;
    const base = fast && fleet >= 4 ? 2 : 1;
    return this.room.reaction(now).phase === "spike" ? base + 1 : base;
  }

  /** Whether this account has used its share of Twitch's rate limit. */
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

  /** One extra reflex turn per spike, and only when the room, not we, started it. */
  private burstAllowed(now: number): boolean {
    const reaction = this.room.reaction(now);
    if (reaction.phase !== "spike" || reaction.eventAt === null) return false;
    if (this.burstSpentOnEvent === reaction.eventAt) return false;
    if (this.lastSentAt !== null && now - this.lastSentAt < Math.max(3000, (this.store.minInterval * 1000) / 2)) return false;
    return reaction.ourReactions === 0;
  }

  /**
   * One turn. `slot` is the account whose timer came due in per-account mode,
   * or null when the room takes a turn and picks who speaks.
   */
  private async runTurn(slot: number | null): Promise<void> {
    if (this.store.slots.length === 0) return;
    if (this.sendableSlots.size === 0) return;
    if (this.claude.isRateLimited()) return;

    const turnStartedAt = Date.now();
    const due = slot !== null || turnStartedAt >= this.nextEligibleAt;

    // Freshest possible context: chat is read at the moment of the decision.
    await this.pollChat();
    this.maybeRefreshMeta();

    if (this.room.size === 0) return;
    if (this.activeChatters() < this.store.minChatters) return;

    // --- Opportunity: is there anything to say? --------------------------------
    const intervalMs = Math.max(1, this.store.minInterval) * 1000;
    const opportunity = scoreOpportunity({
      room: this.room,
      stream: this.stream,
      lastSentAt: this.lastSentAt,
      intervalMs,
      now: turnStartedAt,
    });
    this.lastOpportunity = opportunity;

    let burst = false;
    if (!due) {
      if (!(opportunity.burst && this.burstAllowed(turnStartedAt))) return;
      burst = true;
    }
    if (opportunity.score < OPPORTUNITY_THRESHOLD) {
      this.skip(`nothing to contribute (${opportunity.score.toFixed(2)}: ${opportunity.reasons.join(", ")})`);
      this.rearmCheapSkip(slot, turnStartedAt);
      return;
    }

    let persona: Persona | null;
    let candidateCount: number;
    if (slot === null) {
      const candidates = this.eligible();
      if (candidates.length === 0) {
        this.skip("every account is inside its own cooldown");
        return;
      }
      persona = this.select(candidates);
      candidateCount = candidates.length;
    } else {
      persona = this.personaForSlot(slot);
      candidateCount = 1;
    }
    if (!persona) return;

    // Cheaper than the model call it would otherwise pay for, and the one
    // limit that is not ours to negotiate.
    if (this.overBudget(persona.slot, turnStartedAt)) {
      this.skip(`slot ${persona.slot} has used its ${SEND_BUDGET} messages for this 30s window`);
      this.rearmCheapSkip(slot, turnStartedAt);
      return;
    }

    // Twitch is asked before Claude. A short wait is allowed for a chat view
    // that is still mounting its composer: a page that is one second from
    // ready is not an account that cannot talk, and skipping those was why a
    // freshly opened slot sat out its first minutes.
    const gate = await this.views.sendGate(persona.slot, GATE_WAIT_MS);
    if (!gate.ready) {
      this.lastBlockReason = gate.reason ?? "Twitch is not accepting messages right now.";
      this.skip(`slot ${persona.slot} cannot post: ${this.lastBlockReason}`);
      this.rearmCheapSkip(slot, turnStartedAt);
      return;
    }
    this.lastBlockReason = null;

    // --- The local plan, then the one expensive call ---------------------------
    const identity = persona.identity;
    const mood = this.moodFor(identity);
    const memory = this.memoryFor(identity);
    const profile = this.activeProfile();
    const author = this.slotLogins.get(persona.slot) ?? `slot ${persona.slot}`;

    const plan = buildPlan({
      persona,
      mood,
      memory,
      speaker: author,
      room: this.room,
      stream: this.stream,
      profile,
      relation: this.relationFor(),
      realisedEmojiRate: this.metrics.recentEmojiRate(),
    });
    if (burst) this.burstSpentOnEvent = this.room.reaction(turnStartedAt).eventAt;

    const { system, user } = this.buildPrompt(persona, mood, plan, author);
    const promptTokens = Math.ceil((system.length + user.length) / 4);

    this.modelCalls += 1;
    this.metrics.recordConsidered();
    const generationStartedAt = Date.now();
    const raw = await this.claude.generateComment(user, system);
    const latencyMs = Date.now() - generationStartedAt;
    this.metrics.recordModelCall(promptTokens, Math.ceil((raw ?? "").length / 4), latencyMs);

    if (!raw) {
      this.rearmCheapSkip(slot, turnStartedAt);
      this.skip("the model returned nothing", true);
      return;
    }

    const candidate = parseMessage(raw);
    const decision = (outcome: BotDecision["outcome"], reason: string, text: string | null, intent: string | null, score: number | null) =>
      this.log({ at: Date.now(), outcome, slot: persona!.slot, reason, intent, candidate: text, duplicateScore: score, promptTokens, calledModel: true });

    if (candidate === null) {
      this.quiet += 1;
      this.metrics.recordSilence();
      this.rearm(slot, turnStartedAt, true);
      decision("silence", "the model judged that a real viewer would not have typed", null, null, null);
      return;
    }

    // --- Post-generation gates ------------------------------------------------------
    await this.pollChat();
    const stale = this.staleness(plan);
    if (stale) {
      this.skipped += 1;
      this.metrics.recordDrop("stale");
      this.rearm(slot, turnStartedAt, true);
      decision("dropped", `stale: ${stale}`, candidate, null, null);
      return;
    }

    let message = tidy(candidate);
    const cleaned = this.knowledge.sanitise(message);
    if (cleaned.removed.length > 0) {
      message = cleaned.text;
      if (!message) {
        this.skipped += 1;
        this.metrics.recordDrop("other");
        this.rearm(slot, turnStartedAt, true);
        decision("dropped", `excluded vocabulary: ${cleaned.removed.join(", ")}`, candidate, null, null);
        return;
      }
    }

    message = this.validateEmotes(message, plan);
    message = this.controlEmoji(message, plan, memory);
    if (!message) {
      this.skipped += 1;
      this.metrics.recordDrop("other");
      this.rearm(slot, turnStartedAt, true);
      decision("dropped", "nothing left after emote/emoji control", candidate, null, null);
      return;
    }

    // A question the streamer has already answered is the most conspicuous
    // thing a bot does. Checked against the ledger, not against chat text.
    if (isQuestion(message)) {
      const primary = primaryConcept(message);
      const answered = primary ? this.stream.answers([primary]) : null;
      if (answered) {
        this.skipped += 1;
        this.metrics.recordDrop("other");
        this.rearm(slot, turnStartedAt, true);
        decision("dropped", `asks what the streamer already established (${answered.subject} = ${answered.value})`, message, "ask_streamer", null);
        return;
      }
    }

    const intent = deriveIntent(message, plan);
    const verdict = this.room.isDuplicate(message, intent, { pileOn: plan.act === "echo" });
    if (verdict.duplicate) {
      this.skipped += 1;
      this.metrics.recordDrop(verdict.level === "paraphrase" || verdict.level === "semantic" ? "semantic-duplicate" : "duplicate");
      this.rearm(slot, turnStartedAt, true);
      decision("dropped", `${verdict.level} duplicate of "${verdict.against ?? ""}"`, message, intent, verdict.score);
      return;
    }

    if (overLength(message, plan)) {
      this.skipped += 1;
      this.metrics.recordDrop("over-length");
      this.rearm(slot, turnStartedAt, true);
      decision("dropped", `over-composed: ${message.split(/\s+/).length} words against a ${plan.lengthClass} plan`, message, intent, null);
      return;
    }

    // Claimed synchronously, so a concurrent turn cannot pass the same check.
    this.room.claim(message, intent, persona.slot, author);

    const result = await this.views.injectMessage(persona.slot, message);
    if (result.sent) {
      const now = Date.now();
      this.consecutiveMisses = 0;
      this.turnDurations.push(now - turnStartedAt);
      if (this.turnDurations.length > 10) this.turnDurations.shift();
      // Anchored to the start of the turn, not to the moment the message
      // landed. Generating and sending otherwise add themselves to every gap,
      // so the room slowed down exactly when it was busiest and one unlucky
      // send showed up as a long silence.
      this.rearm(slot, turnStartedAt, false);
      this.recordSend(persona.slot, now);
      this.sent += 1;
      this.lastSentAt = now;
      this.lastMessage = message;
      this.lastError = null;
      this.recentPosts.push({ slot: persona.slot, text: message });
      if (this.recentPosts.length > 20) this.recentPosts = this.recentPosts.slice(-20);

      const style = styleOf(message, new Set(this.room.observedEmotes().map((e) => e.code)));
      const slang = this.slangIn(message);
      const topic = this.room.topics(1)[0]?.term ?? null;
      remember(
        memory,
        message,
        { casing: plan.casing, lengthClass: plan.lengthClass, emoji: style.emoji },
        plan.act,
        topic,
        slang,
        now,
      );
      this.metrics.recordSent({
        at: now,
        slot: persona.slot,
        identity,
        text: message,
        style,
        intent,
        act: plan.act,
        target: plan.target,
        phase: plan.phase,
        slang,
        topic,
        inputTokens: promptTokens,
        outputTokens: Math.ceil(raw.length / 4),
        latencyMs,
      });
      this.recorder.write({
        kind: "sent",
        t: now,
        slot: persona.slot,
        identity,
        text: message,
        act: plan.act,
        intent,
        target: plan.target,
        phase: plan.phase,
        lengthClass: plan.lengthClass,
        casing: plan.casing,
        inputTokens: promptTokens,
        outputTokens: Math.ceil(raw.length / 4),
        latencyMs,
      });
      decision(
        "sent",
        `${burst ? "burst; " : ""}${result.shown === false ? "pane held back; " : ""}opportunity ${opportunity.score.toFixed(2)}; ${plan.act}/${plan.lengthClass}/${plan.casing}; ${candidateCount} eligible`,
        message,
        intent,
        verdict.score,
      );
    } else {
      this.rearm(slot, turnStartedAt, true);
      this.room.release(message);
      this.blocked += 1;
      this.lastError = result.reason ?? "Twitch rejected the message.";
      decision("blocked", this.lastError, message, intent, verdict.score);
    }
  }

  /** The relation ladder, overridden to `close` when a real person just spoke. */
  private relationFor(): Relation {
    const latestReal = this.room.latestRealLine();
    const realIsFresh = latestReal !== null && latestReal.ageMs < 45_000;
    const laddered = this.nextRelation();
    return realIsFresh ? "close" : laddered;
  }

  /**
   * Semantic staleness: what changed while the model was thinking?
   *
   * A decisive grounding change (the streamer said something, an event
   * started, the title changed) invalidates any considered message at once.
   * Low-information lines — emotes, laughs, one-word reactions — do not; a
   * reflex during a spike is still a reflex four "lol"s later. Informative
   * lines from real people invalidate a considered message once a few have
   * landed. No repair call is ever made.
   */
  private staleness(plan: MessagePlan): string | null {
    if (this.stream.groundingVersion !== plan.groundingVersion) {
      return "the streamer established something new while generating";
    }
    if (this.room.decisiveVersion !== plan.decisiveVersion) {
      return "a decisive line arrived while generating";
    }
    const since = this.room.realLinesSince(plan.roomCursor);
    if (since.length === 0) return null;
    const informative = since.filter((line) => !Room.isLowInformation(line.text)).length;
    const lowInfo = since.length - informative;
    if (plan.act === "reflex" || plan.act === "echo") {
      return lowInfo + informative >= 12 ? `${since.length} new lines arrived while generating` : null;
    }
    if (informative >= 3) return `${informative} informative lines arrived while generating`;
    if (lowInfo >= 8) return `${lowInfo} low-information lines arrived while generating`;
    return null;
  }

  /**
   * Wrong-channel emote codes must remain impossible: any token shaped like a
   * channel emote that has not rendered in this channel is stripped, whether
   * or not it happens to be on the excluded list.
   */
  private validateEmotes(message: string, plan: MessagePlan): string {
    const known = new Set(plan.emotes);
    const preferred = new Set(this.knowledge.getVocabulary().preferred);
    const kept = message
      .split(/\s+/)
      .filter((token) => !(EMOTE_SHAPE.test(token) && !known.has(token) && !preferred.has(token)));
    return kept.join(" ").trim();
  }

  /**
   * Distribution-aware emoji control. Not "never the same one as recently":
   * the plan already sampled whether an emoji fits this message from the
   * profile, the persona and the moment. What is prevented here is the
   * mechanical case — one persona using the same visual reaction on
   * consecutive messages — and a message that carries emoji against a plan
   * that had none while our realised rate is already above the reference.
   */
  private controlEmoji(message: string, plan: MessagePlan, memory: PersonaMemory): string {
    const used = message.match(EMOJI);
    if (!used) return message;
    const lastTwo = memory.lastMessages.slice(-2).map((m) => m.text).join(" ");
    const repeated = new Set(used.filter((glyph) => lastTwo.includes(glyph)));
    const rate = this.metrics.recentEmojiRate();
    const reference = this.activeProfile().metrics.emoji / 100;
    const overBudget = plan.emoji === "none" && rate !== null && rate > reference * 1.5;
    if (repeated.size === 0 && !overBudget) return message;
    const stripped = message
      .replace(EMOJI, (glyph) => (overBudget || repeated.has(glyph) ? "" : glyph))
      .replace(/\s+/g, " ")
      .trim();
    // An emoji-only message that lost its emoji has nothing left.
    return stripped;
  }

  /** Preferred/uncommon tokens the message used, for memory and diagnostics. */
  private slangIn(message: string): string[] {
    const vocabulary = this.knowledge.getVocabulary();
    const words = new Set(
      message
        .toLowerCase()
        .replace(/([a-z])\1{2,}/g, "$1")
        .split(/[^a-z0-9']+/)
        .filter(Boolean),
    );
    const tokens = [...vocabulary.preferred, ...vocabulary.uncommon]
      .map((t) => t.toLowerCase().replace(/([a-z])\1{2,}/g, "$1"))
      .filter((t) => /^[a-z0-9']+$/.test(t) && t.length > 1);
    return tokens.filter((t) => words.has(t));
  }

  // --- scheduling -------------------------------------------------------------------------

  private rearmCheapSkip(slot: number | null, base: number): void {
    if (slot === null) return;
    this.rearm(slot, base, true);
  }

  private rearm(slot: number | null, base: number, missed: boolean): void {
    if (slot === null) {
      if (missed) this.scheduleRetry(base);
      else this.scheduleNextOpportunity(base);
      return;
    }
    const min = Math.max(1, this.store.minInterval) * 1000;
    const max = Math.max(min, this.store.maxInterval * 1000);
    const next = () =>
      this.slotNextAt.set(
        slot,
        Math.max(base + min + Math.random() * (max - min), Date.now() + REARM_FLOOR_MS),
      );
    if (!missed) {
      this.slotMisses.set(slot, 0);
      next();
      return;
    }
    const misses = (this.slotMisses.get(slot) ?? 0) + 1;
    this.slotMisses.set(slot, misses);
    if (misses >= 3) {
      this.slotMisses.set(slot, 0);
      next();
      return;
    }
    this.slotNextAt.set(slot, Date.now() + Math.max(400, Math.min(1500, min / 2)));
  }

  private scheduleRetry(startedAt = Date.now()): void {
    this.consecutiveMisses += 1;
    if (this.consecutiveMisses >= 3) {
      this.consecutiveMisses = 0;
      this.scheduleNextOpportunity(startedAt);
      return;
    }
    const retry = Math.min(1000, Math.max(400, (this.store.minInterval * 1000) / 3));
    this.nextEligibleAt = Date.now() + retry;
  }

  /** Rolling turn cost, reported so the operator can see what a turn costs. */
  public expectedTurnMs(): number {
    if (this.turnDurations.length === 0) return 0;
    const total = this.turnDurations.reduce((sum, value) => sum + value, 0);
    return total / this.turnDurations.length;
  }

  /**
   * `base` is the moment the turn began, so the interval already covers the
   * time the turn spent generating and sending; there is nothing left to
   * subtract for it. The floor is what stops a slow turn from firing the next
   * one the instant it finishes.
   */
  private scheduleNextOpportunity(base = Date.now()): void {
    const min = Math.max(1, this.store.minInterval) * 1000;
    const max = Math.max(min, this.store.maxInterval * 1000);
    const target = base + min + Math.random() * (max - min);
    this.nextEligibleAt = Math.max(target, Date.now() + REARM_FLOOR_MS);
  }

  // --- the prompt ---------------------------------------------------------------------------

  /**
   * The prompt, split where it stops changing.
   *
   * `system` is the compiled knowledge core: identical on every turn, so the
   * bridge caches it. `user` is the per-message part: this persona, the
   * stream, the room, the recent lines, the local plan, and at most a few
   * lexicon lines retrieved for this situation. The model's only job is the
   * wording. It is never asked to label, explain or classify.
   */
  private buildPrompt(persona: Persona, mood: SessionMood, plan: MessagePlan, author: string): { system: string; user: string } {
    const brief = this.knowledge.getBrief();
    const energy = plan.energy;
    const latestReal = this.room.latestRealLine();
    const memory = this.memoryFor(persona.identity);

    const realBrief =
      latestReal === null
        ? null
        : [
            latestReal.streamer
              ? `THE STREAMER typed, ${ago(latestReal.ageMs)}: "${latestReal.text}"`
              : `A real viewer (${latestReal.author}) typed, ${ago(latestReal.ageMs)}: "${latestReal.text}"`,
            latestReal.streamer
              ? "That is fact about this stream. If it corrects something chat is saying, that bit is dead."
              : "That is a real person, not one of your side.",
          ].join("\n");

    const own = memory.lastMessages.slice(-2).map((m) => `"${m.text}"`);
    const habits = describeHabits(persona);

    // Lexicon retrieval is skipped outright for plain remarks and questions,
    // and skipped at random otherwise, so roughly half of messages are written
    // with no slang on the table at all. Retrieval never returns excluded terms.
    const slangRoll = Math.random();
    const wantsLexicon =
      plan.act !== "plain" && plan.act !== "question" && slangRoll < 0.25 + persona.slangIntensity * 0.5;
    const lexicon = wantsLexicon ? this.knowledge.relevant(plan.situation, this.room.realLines(4)) : [];

    const blocks: (string | null)[] = [
      `You are ${author}, one viewer in the Twitch chat for ${this.store.channel}. ` +
        "Type the one message you would type right now, or decide you would type nothing.",
      `You in particular: ${describePersona(persona, mood)}.${habits ? ` You usually ${habits}.` : ""}`,
      this.stream.brief().join("\n") || null,
      realBrief,
      `The room right now: ${ENERGY_BRIEF[energy] ?? ENERGY_BRIEF.steady}` +
        (plan.phase !== "idle" ? `; the room is in the ${plan.phase} of a reaction` : "") +
        ".",
      "Shared state of the room:\n" + this.room.digest(),
      "Recent messages, oldest last. A line marked [one of your accounts] was written by your own side: " +
        "it is not evidence that anything happened. Only the streamer and real viewers establish fact.\n" +
        this.room.verbatim(8).join("\n"),
      own.length > 0 ? `Your own last messages, not to be repeated in words or in shape: ${own.join(", ")}` : null,
      ["This message:", ...planBrief(plan), "- Say one thing. Never repeat, rephrase or re-ask anything above. Never explain."].join("\n"),
      lexicon.length > 0
        ? "Words that might fit here, only if one genuinely does; plain language is just as good:\n" +
          lexicon.map((line) => `- ${line}`).join("\n")
        : null,
      "Reply with the message text only, exactly as it would appear in chat. No label, no quotes, no explanation. " +
        "If a real viewer would type nothing at this moment, reply with exactly: (nothing)",
    ];

    return {
      system: brief.trimEnd(),
      user: blocks.filter((block): block is string => block !== null).join("\n\n"),
    };
  }
}

/**
 * The model's reply as a message, or null when it declined.
 *
 * Only the first line counts. A label from the older `<intent> | <message>`
 * format is stripped if it comes back out of habit; a pipe inside an ordinary
 * message is left alone.
 */
export function parseMessage(raw: string): string | null {
  let line = raw.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  line = line.replace(/^(message|reply|chat)\s*:\s*/i, "");
  const split = line.indexOf("|");
  if (split !== -1) {
    const label = line.slice(0, split).trim().toLowerCase().replace(/^intent\s*:\s*/, "");
    if (LEGACY_INTENTS.has(label)) line = line.slice(split + 1).trim();
  }
  line = line.replace(/^["'“‘]+|["'”’]+$/g, "").trim();
  if (!line || DECLINED.test(line)) return null;
  return line;
}

/** Kept for the offline harness: the older labelled format, parsed the same way. */
export function parseReply(raw: string): { intent: string; message: string } {
  const line = raw.replace(/\s+/g, " ").trim();
  const split = line.indexOf("|");
  if (split === -1) return { intent: "other", message: line };
  const label = line.slice(0, split).trim().toLowerCase().replace(/^intent\s*:\s*/, "");
  if (!LEGACY_INTENTS.has(label)) return { intent: "other", message: line };
  return { intent: label, message: line.slice(split + 1).trim() };
}

/** How long ago, coarsely. Deliberately not a number. */
function ago(ms: number): string {
  if (ms < 15_000) return "just now";
  if (ms < 60_000) return "a moment ago";
  if (ms < 5 * 60_000) return "a few minutes ago";
  return "a while back";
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

export { isQuestion };
