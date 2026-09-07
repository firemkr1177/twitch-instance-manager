import { statSync, readFileSync, existsSync } from "node:fs";

/**
 * StreamState: what is authoritatively known about the stream itself.
 *
 * Chat text used to be the only input, which meant the model was asked to
 * infer what was happening from viewers' reactions to it. This layer holds the
 * cheap facts that can be established locally — title, category, whether the
 * stream is live, what the streamer has said (typed, or spoken through an
 * optional transcript) — and a very small ledger of facts extracted from those
 * lines, each tagged with where it came from and how much it can be trusted.
 *
 * Nothing here calls a model. Nothing here is a transcript dump: only the
 * newest utterances, the current subject and the handful of facts that are
 * still fresh reach the prompt.
 *
 * Three grades of knowledge, kept apart on purpose:
 *
 *   fact       the streamer established it (typed it, or said it on stream)
 *   inference  the room most likely believes it (metadata, repeated agreement)
 *   claim      a viewer said it and nobody confirmed it
 *
 * Claims never become facts by being repeated. Only the streamer promotes one.
 */

export type FactType = "fact" | "inference" | "claim";
export type FactSource = "streamer" | "transcript" | "viewer" | "metadata";

export interface Fact {
  /** Coarse subject, e.g. `trip.company`, `activity`, `absence`. */
  subject: string;
  /** The value in the speaker's own words, trimmed. */
  value: string;
  source: FactSource;
  type: FactType;
  at: number;
  /** How long the fact stays current. */
  ttlMs: number;
  /** True when the line negated something ("no music is being played"). */
  negated: boolean;
}

export interface StreamMetadata {
  channel: string;
  title: string | null;
  category: string | null;
  live: boolean | null;
  viewers: number | null;
  updatedAt: number;
}

export interface Utterance {
  text: string;
  at: number;
  /** `chat` when the streamer typed it, `voice` when a transcript supplied it. */
  via: "chat" | "voice";
}

/** Anything that can deliver streamer speech as short timestamped lines. */
export interface TranscriptSource {
  start(onUtterance: (text: string, at: number) => void): void;
  stop(): void;
  describe(): string;
}

const UTTERANCE_LIMIT = 12;
const UTTERANCE_TTL_MS = 6 * 60_000;
const FACT_TTL_MS = 12 * 60_000;
const CLAIM_TTL_MS = 4 * 60_000;
/** Facts the prompt is allowed to carry. Small on purpose. */
const FACT_BRIEF_LIMIT = 4;

/**
 * Subject extractors. Deliberately few and coarse: they exist to stop the
 * room asking what the streamer already answered, not to build an ontology.
 * Each pattern captures the value in the streamer's own words.
 */
const EXTRACTORS: { subject: string; pattern: RegExp; negatable?: boolean }[] = [
  { subject: "trip.company", pattern: /\b(?:went|was|there|go(?:ing)?)\b[^.!?]{0,20}?\bwith (my |the |some )?([a-z]+(?: [a-z]+)?)/i },
  { subject: "trip.company", pattern: /\b(alone|solo|by myself|on my own)\b/i },
  { subject: "trip.location", pattern: /\b(?:in|to|from|holiday,?|vacation,?|trip to)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)?)\b/ },
  { subject: "trip.location", pattern: /\b(?:was|went|been)\s+(?:on holiday|on vacation|away)\s*(?:in|to)?\s*,?\s*([a-z]{3,}(?: [a-z]+)?)/i },
  { subject: "trip.duration", pattern: /\b(?:for|about|like)\s+(\d+|a|two|three|four|five|six|seven|a couple of|a few)\s+(days?|weeks?|months?|hours?)\b/i },
  { subject: "quality", pattern: /\bit was (?:so |really |kinda |pretty |actually )?(tuff|rough|great|good|bad|fun|amazing|terrible|mid|fire|boring|insane|nice|cold|hot)\b/i },
  { subject: "activity", pattern: /\b(?:playing|we(?:'re| are) doing|doing|today is|tonight is|its)\s+([a-z0-9]+(?: [a-z0-9]+){0,2})\s*(?:today|tonight|now|stream)?\b/i },
  { subject: "absence", pattern: /\b(?:im|i'm|we're|were|we are|i am)\s+(back|live|finally back|finally streaming|streaming again)\b/i },
  { subject: "absence", pattern: /\b(finally streaming|back from|been gone|been away|took a break|havent streamed|haven't streamed)\b/i },
  { subject: "plan", pattern: /\b(?:gonna|going to|about to|finna|next (?:is|up)|later (?:is|we))\s+([a-z]+(?: [a-z]+){0,3})/i },
  { subject: "gear", pattern: /\b(mic|camera|audio|sound|lighting|setup|pc|internet|wifi)\b[^.!?]{0,25}?\b(broke|broken|new|fixed|dead|bad|lagging|cutting out|muted)\b/i, negatable: true },
  { subject: "music", pattern: /\b(no music|music is (?:off|not playing|not on)|not playing music|isnt music|isn't music)\b/i, negatable: true },
  { subject: "music", pattern: /\b(playing music|music on|got music)\b/i },
];

/** A line that denies something, so the fact is a negation. */
const NEGATION = /\b(no|not|nah|never|isnt|isn't|aint|ain't|wasnt|wasn't|didnt|didn't|dont|don't|nothing)\b/i;

/** Enough energy in a typed line to count as an event on its own. */
const salienceOf = (text: string): number => {
  let score = 0;
  const letters = text.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 3 && letters === letters.toUpperCase()) score += 0.35;
  if (/([A-Za-z])\1{2,}/.test(text)) score += 0.2;
  if (/[!?]{2,}/.test(text)) score += 0.2;
  if (/\b(bro|nah|what|wtf|omg|no way|lets go|let's go|holy|oh my)\b/i.test(text)) score += 0.2;
  if (text.trim().split(/\s+/).length <= 3) score += 0.1;
  return Math.min(1, score);
};

export class StreamState {
  private meta: StreamMetadata;
  private utterances: Utterance[] = [];
  private facts: Fact[] = [];
  /**
   * Bumped on every change, however small. Compared by the staleness gate.
   */
  private _version = 0;
  /**
   * Bumped only by decisive changes: a new streamer utterance, a new or
   * negated fact from the streamer, or the title/category changing. A response
   * generated before one of these is wrong by construction and is dropped
   * without a second model call.
   */
  private _groundingVersion = 0;
  private lastStreamerAt: number | null = null;
  /** Rolling list of title/category changes, for the recorder and diagnostics. */
  private changes: { at: number; what: string }[] = [];
  private transcript: TranscriptSource | null = null;

  constructor(channel: string) {
    this.meta = { channel, title: null, category: null, live: null, viewers: null, updatedAt: 0 };
  }

  get version(): number {
    return this._version;
  }

  get groundingVersion(): number {
    return this._groundingVersion;
  }

  metadata(): StreamMetadata {
    return { ...this.meta };
  }

  setChannel(channel: string): void {
    if (channel === this.meta.channel) return;
    this.meta = { channel, title: null, category: null, live: null, viewers: null, updatedAt: 0 };
    this.utterances = [];
    this.facts = [];
    this._version += 1;
    this._groundingVersion += 1;
  }

  /** Title, category and liveness, from wherever the app could read them. */
  ingestMetadata(update: Partial<Omit<StreamMetadata, "channel" | "updatedAt">>): void {
    const now = Date.now();
    let decisive = false;
    if (update.title !== undefined && update.title !== this.meta.title) {
      if (this.meta.title !== null) this.changes.push({ at: now, what: `title: ${update.title}` });
      this.meta.title = update.title;
      decisive = true;
    }
    if (update.category !== undefined && update.category !== this.meta.category) {
      if (this.meta.category !== null) this.changes.push({ at: now, what: `category: ${update.category}` });
      this.meta.category = update.category;
      decisive = true;
      if (update.category) {
        this.remember("activity", update.category, "metadata", "inference", now, false, FACT_TTL_MS * 4);
      }
    }
    if (update.live !== undefined && update.live !== this.meta.live) {
      this.meta.live = update.live;
      decisive = decisive || this.meta.live !== null;
    }
    if (update.viewers !== undefined) this.meta.viewers = update.viewers;
    this.meta.updatedAt = now;
    this._version += 1;
    if (decisive) this._groundingVersion += 1;
    if (this.changes.length > 20) this.changes = this.changes.slice(-20);
  }

  /** Something the streamer said out loud, from a transcript source. */
  ingestUtterance(text: string, at = Date.now()): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    this.push({ text: clean, at, via: "voice" });
    this.extract(clean, "transcript", at);
    this.lastStreamerAt = at;
    this._version += 1;
    this._groundingVersion += 1;
  }

  /**
   * A line from chat. Streamer lines are utterances and fact sources; viewer
   * statements are claims; viewer questions are nothing at all.
   */
  ingestChatLine(text: string, speaker: "streamer" | "viewer" | "us", at = Date.now()): void {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return;
    if (speaker === "streamer") {
      this.push({ text: clean, at, via: "chat" });
      const added = this.extract(clean, "streamer", at);
      this.lastStreamerAt = at;
      this._version += 1;
      // A streamer line is decisive when it establishes or denies something.
      // "lol" is not grounding; "nah i went with friends" is.
      if (added > 0 || NEGATION.test(clean) || salienceOf(clean) >= 0.5) this._groundingVersion += 1;
      return;
    }
    if (speaker === "viewer") {
      if (isQuestionLike(clean)) return;
      this.extract(clean, "viewer", at);
      this._version += 1;
    }
  }

  private push(utterance: Utterance): void {
    this.utterances.push(utterance);
    if (this.utterances.length > UTTERANCE_LIMIT) this.utterances = this.utterances.slice(-UTTERANCE_LIMIT);
  }

  private remember(
    subject: string,
    value: string,
    source: FactSource,
    type: FactType,
    at: number,
    negated: boolean,
    ttlMs: number,
  ): void {
    // A streamer fact on a subject replaces anything weaker on that subject.
    // A viewer claim never displaces a fact.
    const existing = this.facts.find((f) => f.subject === subject);
    if (existing) {
      const rank = (f: { type: FactType }) => (f.type === "fact" ? 2 : f.type === "inference" ? 1 : 0);
      const incomingRank = type === "fact" ? 2 : type === "inference" ? 1 : 0;
      if (incomingRank < rank(existing) && at - existing.at < existing.ttlMs) return;
      this.facts = this.facts.filter((f) => f !== existing);
    }
    this.facts.push({ subject, value: value.trim().slice(0, 60), source, type, at, ttlMs, negated });
    if (this.facts.length > 24) this.facts = this.facts.slice(-24);
  }

  /** Runs the extractors over one line. Returns how many facts it produced. */
  private extract(text: string, source: FactSource, at: number): number {
    const type: FactType = source === "viewer" ? "claim" : "fact";
    const ttl = source === "viewer" ? CLAIM_TTL_MS : FACT_TTL_MS;
    let added = 0;
    for (const extractor of EXTRACTORS) {
      const match = extractor.pattern.exec(text);
      if (!match) continue;
      const captured = (match[2] ?? match[1] ?? "").trim();
      if (!captured) continue;
      // Skip pronoun-only captures ("with you", "with it").
      if (/^(you|it|them|him|her|that|this|us|me)$/i.test(captured)) continue;
      const negated = extractor.negatable === true && NEGATION.test(text);
      this.remember(extractor.subject, negated ? `not ${captured}` : captured, source, type, at, negated, ttl);
      added += 1;
    }
    return added;
  }

  private fresh(now = Date.now()): Fact[] {
    return this.facts.filter((f) => now - f.at < f.ttlMs);
  }

  /** Facts the streamer established, freshest first. */
  establishedFacts(now = Date.now()): Fact[] {
    return this.fresh(now)
      .filter((f) => f.type === "fact")
      .sort((a, b) => b.at - a.at);
  }

  /** Viewer claims nobody confirmed. Diagnostics and the recorder only. */
  openClaims(now = Date.now()): Fact[] {
    return this.fresh(now).filter((f) => f.type === "claim");
  }

  /**
   * Whether a question is already answered by an established fact.
   *
   * `subjects` are the concepts the question touches, as computed by the room
   * (`conceptsOf`). The mapping between those coarse concepts and the ledger's
   * subjects is by prefix, so `company` covers `trip.company`.
   */
  answers(subjects: Iterable<string>, now = Date.now()): Fact | null {
    const facts = this.establishedFacts(now);
    for (const concept of subjects) {
      const hit = facts.find((f) => f.subject === concept || f.subject.endsWith(`.${concept}`));
      if (hit) return hit;
    }
    return null;
  }

  /** Newest utterances, freshest last. */
  recentUtterances(limit = 3, now = Date.now()): Utterance[] {
    return this.utterances.filter((u) => now - u.at < UTTERANCE_TTL_MS).slice(-limit);
  }

  latestUtterance(now = Date.now()): (Utterance & { ageMs: number }) | null {
    const last = this.utterances[this.utterances.length - 1];
    if (!last || now - last.at >= UTTERANCE_TTL_MS) return null;
    return { ...last, ageMs: now - last.at };
  }

  /** True when the streamer has said anything, typed or spoken, recently. */
  streamerActiveWithin(ms: number, now = Date.now()): boolean {
    return this.lastStreamerAt !== null && now - this.lastStreamerAt < ms;
  }

  /**
   * The current subject: what the streamer is on about, in a few words.
   *
   * The newest utterance wins; the title is the fallback because it is the one
   * thing the streamer wrote down about what the stream is.
   */
  subject(now = Date.now()): string | null {
    const latest = this.latestUtterance(now);
    if (latest && latest.ageMs < 3 * 60_000) return latest.text.slice(0, 80);
    const activity = this.fresh(now).find((f) => f.subject === "activity" && f.type === "fact");
    if (activity) return activity.value;
    return this.meta.title ?? this.meta.category ?? null;
  }

  /** The salience of the latest streamer line, for reaction-phase detection. */
  latestSalience(now = Date.now()): number {
    const latest = this.latestUtterance(now);
    if (!latest || latest.ageMs > 20_000) return 0;
    return salienceOf(latest.text);
  }

  recentChanges(): { at: number; what: string }[] {
    return this.changes.slice(-5);
  }

  /**
   * The compact lines that reach the prompt. Stream identity, the freshest
   * thing the streamer said, and at most a handful of established facts.
   * Claims are deliberately absent: an unconfirmed viewer statement is not
   * something the next message should treat as true.
   */
  brief(now = Date.now()): string[] {
    const lines: string[] = [];
    const parts: string[] = [];
    if (this.meta.title) parts.push(`"${this.meta.title}"`);
    if (this.meta.category) parts.push(this.meta.category);
    if (this.meta.live === false) parts.push("currently offline");
    if (parts.length > 0) lines.push(`Stream: ${parts.join(" — ")}`);

    const voice = this.recentUtterances(2, now).filter((u) => u.via === "voice");
    if (voice.length > 0) {
      const last = voice[voice.length - 1] as Utterance;
      lines.push(`The streamer said out loud, ${ago(now - last.at)}: "${last.text}"`);
    }

    const facts = this.establishedFacts(now).slice(0, FACT_BRIEF_LIMIT);
    if (facts.length > 0) {
      lines.push(
        "Established by the streamer (do not ask about these, do not contradict them): " +
          facts.map((f) => `${f.subject.replace(/^trip\./, "")} = ${f.value}`).join("; "),
      );
    }
    const change = this.changes[this.changes.length - 1];
    if (change && now - change.at < 3 * 60_000) lines.push(`Just changed: ${change.what}`);
    return lines;
  }

  // --- transcript source ------------------------------------------------------

  attachTranscript(source: TranscriptSource | null): void {
    this.transcript?.stop();
    this.transcript = source;
    source?.start((text, at) => this.ingestUtterance(text, at));
  }

  transcriptDescription(): string | null {
    return this.transcript?.describe() ?? null;
  }

  stop(): void {
    this.transcript?.stop();
    this.transcript = null;
  }
}

function isQuestionLike(text: string): boolean {
  const t = text.trim();
  if (t.includes("?")) return true;
  if (/\bor\s+(nah|not|what)\b/i.test(t)) return true;
  return /^(who|what|whats|when|where|why|how|which|is|are|was|were|do|does|did|can|could|will|would|any|anyone|u |you )\b/i.test(t);
}

function ago(ms: number): string {
  if (ms < 15_000) return "just now";
  if (ms < 60_000) return "a moment ago";
  if (ms < 5 * 60_000) return "a few minutes ago";
  return "a while back";
}

/**
 * Tails a file that a local transcriber appends to.
 *
 * Any transcription tool can feed the app without the app bundling one: each
 * line is either JSON `{"t": <epoch ms>, "text": "..."}` or plain text (stamped
 * with the time it was read). Polled rather than watched, because `fs.watch`
 * is unreliable on Windows for files another process holds open.
 */
export class FileTailTranscript implements TranscriptSource {
  private timer: NodeJS.Timeout | null = null;
  private offset = 0;

  constructor(
    private readonly file: string,
    private readonly pollMs = 1000,
  ) {}

  describe(): string {
    return `transcript file ${this.file}`;
  }

  start(onUtterance: (text: string, at: number) => void): void {
    this.stop();
    // Start from the end: old lines are not "what the streamer just said".
    try {
      this.offset = existsSync(this.file) ? statSync(this.file).size : 0;
    } catch {
      this.offset = 0;
    }
    this.timer = setInterval(() => {
      try {
        if (!existsSync(this.file)) return;
        const size = statSync(this.file).size;
        if (size < this.offset) this.offset = 0;
        if (size === this.offset) return;
        const buffer = readFileSync(this.file);
        const chunk = buffer.subarray(this.offset, size).toString("utf8");
        this.offset = size;
        for (const raw of chunk.split("\n")) {
          const line = raw.trim();
          if (!line) continue;
          if (line.startsWith("{")) {
            try {
              const parsed = JSON.parse(line) as { t?: number; text?: string };
              if (parsed.text) onUtterance(parsed.text, typeof parsed.t === "number" ? parsed.t : Date.now());
              continue;
            } catch {
              // fall through to plain text
            }
          }
          onUtterance(line, Date.now());
        }
      } catch {
        // Transient read error; the next poll retries.
      }
    }, this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
