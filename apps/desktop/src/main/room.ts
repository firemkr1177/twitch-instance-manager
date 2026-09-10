/**
 * One shared view of the room that every persona reads from.
 *
 * The accounts used to be independent: each held its own slice of chat and
 * decided alone, which is why several of them asked the streamer the same thing
 * in different words within a few seconds. Everything about what has been said,
 * asked, joked about and covered now lives here, and every decision consults it.
 *
 * Every line has an identity. Twitch's own message id and server timestamp
 * come through the scraper when the page's props can be reached; a line that
 * only had a display name and text is keyed by those and marked as such. The
 * room never collapses two genuine messages into one because they happened to
 * read the same, and it never re-admits a line it has already seen.
 *
 * Nothing in this file calls a model. It is all deterministic bookkeeping, so
 * it can run on every tick and gate the expensive call rather than following it.
 */

export type Speaker = "streamer" | "viewer" | "us";

export interface RoomMessage {
  /** Twitch's message id, or a `dom:` key when the page gave none. */
  id: string;
  /** Where the identity came from. */
  identity: "twitch" | "dom";
  /** Display name as rendered. */
  author: string;
  /** Twitch login (lowercase) when known. */
  login: string | null;
  userId: string | null;
  text: string;
  /** Twitch's server time when known, otherwise ingest time. */
  at: number;
  speaker: Speaker;
  /** True for scrollback the page loaded, never a live event. */
  isHistorical: boolean;
  replyToId: string | null;
  /** Set for our own messages: the behaviour class derived after generation. */
  intent?: string;
  /** Slot that posted it, for our own messages. */
  slot?: number;
  /** The plan the message came from, for our own messages. */
  planId?: string;
  /** The real line our message was anchored to, if any. */
  anchorId?: string;
  /** How our own line matched what we intended to send. */
  integrity?: "verified" | "mismatch" | "unclaimed";
  /** Emote codes that rendered as images in this line, when the DOM said so. */
  emotes?: string[];
  /** Monotonic sequence number, so "what arrived since" is a comparison. */
  seq: number;
}

export interface IngestRow {
  id?: string;
  identity?: "twitch" | "dom";
  at?: number;
  author: string;
  login?: string;
  userId?: string;
  text: string;
  isBroadcaster?: boolean;
  isHistorical?: boolean;
  deleted?: boolean;
  replyToId?: string;
  emotes?: string[];
}

/** Text we decided to send, waiting for Twitch to echo it back. */
export interface Claim {
  id: string;
  login: string;
  slot: number;
  text: string;
  intent: string;
  planId: string | null;
  anchorId: string | null;
  at: number;
  seq: number;
}

/**
 * What the room found when one of our own logins produced a line.
 *
 *   verified   the line equals a pending claim: the send is confirmed
 *   mismatch   the line contains a pending claim's text with other text
 *              attached, or a pending claim of ours came back different:
 *              a send-integrity failure, never a success
 *   unclaimed  our login posted something we never claimed (the operator
 *              typed by hand, or a claim already expired)
 */
export interface IntegrityEvent {
  kind: "verified" | "mismatch" | "unclaimed";
  login: string;
  slot: number | null;
  expected: string | null;
  actual: string;
  messageId: string;
  claimId: string | null;
  claimAgeMs: number | null;
  at: number;
}

/** How far back "recent" reaches for topic and repetition purposes. */
const RECENT_MS = 4 * 60 * 1000;
/** Hard cap on retained history. */
const LIMIT = 300;
/** Seen-key memory, so pruned lines cannot be re-ingested from a scrape. */
const SEEN_LIMIT = 6000;
/** How far into the past a DOM-keyed initial scrollback is assumed to stretch. */
const BACKLOG_SPREAD_MS = 2 * 60 * 1000;
/** A claim that never echoed back is forgotten after this long. */
const CLAIM_TTL_MS = 25_000;
/** A streamer line that denies, corrects or answers: decisive for staleness. */
const CORRECTION = /\b(no|not|nah|nope|never|isnt|isn't|aint|ain't|wasnt|wasn't|didnt|didn't|dont|don't|wrong|actually|nothing|stop)\b/i;

/**
 * Fewest words either side needs before word-overlap scoring means anything.
 *
 * Two people typing a two-word reaction to the same moment share most of their
 * words by definition, which is a crowd behaving normally rather than a repeat.
 * Exact matching still catches a genuine one.
 */
const MIN_OVERLAP_WORDS = 3;

const STOPWORDS = new Set(
  ("a an the and or but if then than that this these those is are was were be been being am " +
    "do does did doing have has had having i you he she it we they me him her them my your his " +
    "its our their to of in on at for with from by about as into like through after over " +
    "between out up down off again further once here there all any both each few more most " +
    "other some such no nor not only own same so too very can will just should now u ur im " +
    "dont doesnt didnt cant wont aint got get gonna wanna gotta yall thats whats hes shes " +
    "theyre youre ive lol lmao bro yeah yea nah ok okay oh ah hmm yo")
    .split(" ")
    .filter(Boolean),
);

/**
 * A coarse map from surface words to the concept a message is *about*.
 *
 * This is a feature extractor, not a phrase list: it exists so that "who went
 * with you" and "did you go alone or with friends" both come out as the company
 * concept despite sharing almost no words. It is deliberately small and it is
 * only the safety net — the primary defence against saying the same thing twice
 * is that the planner never puts the same question in a batch twice and the
 * model is shown what has already been covered.
 */
const CONCEPTS: Record<string, string[]> = {
  company: ["who", "with", "alone", "friends", "solo", "together", "anyone", "family", "guys", "bring"],
  quality: ["worth", "good", "fun", "enjoy", "enjoyed", "bad", "better", "best", "great", "nice", "tuff", "rough", "regret", "like"],
  duration: ["long", "days", "day", "week", "weeks", "month", "months", "hours", "while", "when"],
  location: ["where", "place", "country", "city", "been", "went", "go", "going", "trip", "abroad"],
  reason: ["why", "reason", "because", "how come", "explain"],
  plan: ["plan", "next", "today", "doing", "schedule", "later", "tonight", "stream"],
  identity: ["what game", "what is", "whats this", "which game", "called", "name"],
  proof: ["pics", "pictures", "photos", "video", "proof", "evidence", "post", "posted"],
  gear: ["mic", "setup", "camera", "audio", "sound", "quality", "screen", "lighting"],
  absence: ["back", "gone", "missed", "away", "return", "returned", "hiatus", "miss"],
};

export const contentWords = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/'/g, ""))
    // Collapse stretched letters so "worthhh" and "worth" are one word.
    .map((word) => word.replace(/([a-z])\1{2,}/g, "$1"))
    .filter((word) => word.length > 1 && !STOPWORDS.has(word));

/**
 * True for anything shaped like a question.
 *
 * A question mark, "or nah", or a question word at the start. A bare "u" /
 * "you" opener used to count too, which labelled half of all address ("u
 * good", "you got this") as questions; it now needs a question-shaped
 * continuation.
 */
export function isQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.includes("?")) return true;
  if (/\bor\s+(nah|not|what)\b/i.test(trimmed)) return true;
  // A leading vocative ("chat what game is this") does not stop it being one.
  const bare = trimmed.replace(/^(chat|bro|yo|wait|so|ok|hey|guys|streamer)[,\s]+/i, "");
  if (/^(who|what|whats|when|where|why|how|which)\b/i.test(bare)) return true;
  if (/^(is|are|was|were|do|does|did|can|could|will|would|any|anyone)\s+\S+\s+\S+/i.test(bare)) return true;
  return /^(u|you)\s+(good|ok|okay|there|alive|seen|know|think|got|gonna|going|playing|streaming|coming|back)\b/i.test(bare) &&
    /\b(tho|though|or|rn|yet|today|tonight|ever|still)\b/i.test(bare);
}

/** Which concepts a message touches. */
export function conceptsOf(text: string): Set<string> {
  const lower = " " + text.toLowerCase() + " ";
  const words = new Set(contentWords(text));
  const found = new Set<string>();
  for (const [concept, markers] of Object.entries(CONCEPTS)) {
    for (const marker of markers) {
      const hit = marker.includes(" ") ? lower.includes(marker) : words.has(marker);
      if (hit) {
        found.add(concept);
        break;
      }
    }
  }
  return found;
}

/**
 * The one concept a question is mainly about. The question word decides where
 * there is one; otherwise the concept with the most markers.
 */
export function primaryConcept(text: string): string | null {
  const lower = text.toLowerCase();
  if (/^\s*who\b|\bwho (did|went|was)\b/.test(lower)) return "company";
  if (/\bwhere\b/.test(lower)) return "location";
  if (/\bhow long\b|\bhow many (days|weeks|hours)\b|\bwhen\b/.test(lower)) return "duration";
  if (/\bwhy\b|\bhow come\b/.test(lower)) return "reason";
  if (/\bwhat game\b|\bwhich game\b|\bwhat is this\b|\bwhats this\b/.test(lower)) return "identity";
  const words = new Set(contentWords(text));
  let best: string | null = null;
  let bestHits = 0;
  for (const [concept, markers] of Object.entries(CONCEPTS)) {
    let hits = 0;
    for (const marker of markers) {
      if (marker.includes(" ") ? ` ${lower} `.includes(marker) : words.has(marker)) hits += 1;
    }
    if (hits > bestHits) {
      best = concept;
      bestHits = hits;
    }
  }
  return best;
}

/** Overlap as a share of everything either message used (Jaccard). */
const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
};

/**
 * Emoji survive this deliberately. Stripping them would flatten every
 * emote-only message to the empty string, and empty compares equal to empty.
 */
export const normalise = (text: string): string =>
  text
    .toLowerCase()
    .replace(/([a-z])\1{2,}/g, "$1")
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

// --- local semantic fingerprint -------------------------------------------------

const FP_DIMENSIONS = 256;

const stem = (word: string): string =>
  word
    .replace(/(able|ing|edly|ed|ies|es|s|ly|er)$/i, "")
    .replace(/'/g, "");

/**
 * A cheap local semantic representation for longer messages and questions:
 * stemmed content words hashed as character trigrams into a small dense
 * vector. Cosine similarity survives word order, inflection and one
 * substituted word. Never applied to short reactions.
 */
export function fingerprint(text: string): Float32Array | null {
  const words = contentWords(text).map(stem).filter((w) => w.length > 1);
  if (words.length === 0) return null;
  const vector = new Float32Array(FP_DIMENSIONS);
  for (const word of words) {
    const padded = ` ${word} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      let hash = 0x811c9dc5;
      for (let k = i; k < i + 3; k += 1) {
        hash ^= padded.charCodeAt(k);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      const slot = hash % FP_DIMENSIONS;
      vector[slot] = (vector[slot] ?? 0) + 1;
    }
    let whole = 0x811c9dc5;
    for (let k = 0; k < word.length; k += 1) {
      whole ^= word.charCodeAt(k);
      whole = Math.imul(whole, 0x01000193) >>> 0;
    }
    const wholeSlot = whole % FP_DIMENSIONS;
    vector[wholeSlot] = (vector[wholeSlot] ?? 0) + 2;
  }
  return vector;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export const FINGERPRINT_THRESHOLD = 0.6;

/** Intents that take a conversational turn, rather than react to one. */
const SATURATING_INTENTS = new Set(["ask_streamer", "ask_chat", "request", "topic_change"]);

export type DuplicateLevel = "exact" | "near-text" | "semantic" | "paraphrase" | "conversational";

export interface DuplicateVerdict {
  duplicate: boolean;
  level?: DuplicateLevel;
  /** 0–1; how close the nearest recent message was. */
  score: number;
  /** The message it collided with. */
  against?: string;
  /** Set when an exact match was allowed as a pile-on echo. */
  pileOn?: boolean;
}

export type Energy = "quiet" | "steady" | "busy" | "chaotic";

/**
 * Where the room is in a reaction to the latest salient event.
 *
 *   idle         nothing recent worth reacting to; ordinary chat
 *   spike        the first seconds after a trigger: reflexes, no cleverness
 *   elaboration  the room is starting to say something specific about it
 *   decay        the reaction is thinning; drift or silence is preferable
 */
export type Phase = "idle" | "spike" | "elaboration" | "decay";

export interface ReactionState {
  phase: Phase;
  eventAt: number | null;
  /** The line that triggered it, when a line did. */
  eventId: string | null;
  salience: number;
  reactions: number;
  ourReactions: number;
  pileOnUsed: boolean;
}

const SPIKE_MS = 8_000;
const ELABORATION_MS = 25_000;
const DECAY_MS = 60_000;

export interface ObservedEmote {
  code: string;
  count: number;
  lastSeenAt: number;
}

/** A compact, model-facing description of the room's state. */
export interface RoomState {
  energy: Energy;
  phase: Phase;
  salience: number;
  activeChatters: number;
  ourShare: number;
  topics: string[];
  openQuestions: string[];
  coveredConcepts: string[];
  saturated: boolean;
  questionRatio: number;
}

export class Room {
  private messages: RoomMessage[] = [];
  /** Text we have already decided to send, before Twitch confirms it. */
  private claims: Claim[] = [];
  /** Identity keys already ingested, kept well beyond the retained window. */
  private seen = new Map<string, true>();
  private byId = new Map<string, RoomMessage>();
  private seq = 0;
  private claimCounter = 0;
  /** Bumped on every ingested line. */
  private _version = 0;
  /**
   * Bumped only when something that changes the meaning of the moment
   * arrives: a loud real line, a streamer correction, or a reaction starting.
   */
  private _decisiveVersion = 0;
  private lastRealAt: number | null = null;
  private lastStreamerAt: number | null = null;
  private event: { at: number; id: string | null; salience: number; seqAt: number; pileOnUsed: boolean } | null = null;
  private emotes = new Map<string, ObservedEmote>();
  private mentions: { from: string; to: string; at: number }[] = [];
  private fingerprints = new Map<string, Float32Array | null>();
  private integrityQueue: IntegrityEvent[] = [];
  private lastSpokeBySlot = new Map<number, number>();
  private lastSpokeByLogin = new Map<string, number>();

  constructor(private broadcaster: string) {}

  setBroadcaster(channel: string): void {
    this.broadcaster = channel.trim().toLowerCase();
  }

  get version(): number {
    return this._version;
  }

  get decisiveVersion(): number {
    return this._decisiveVersion;
  }

  /** The current sequence number, for "what arrived after this" comparisons. */
  get cursor(): number {
    return this.seq;
  }

  get size(): number {
    return this.messages.length;
  }

  /**
   * A key that changes whenever anything the derived views read has changed:
   * a line ingested, a claim made or released, the reaction event replaced.
   * `seq` covers ingest and claims, `claims.length` covers release.
   */
  private shape(): string {
    return `${this.seq}:${this.claims.length}:${this._decisiveVersion}:${this.event?.at ?? 0}`;
  }

  /**
   * Derived room views are recomputed when the room changes, not on a clock.
   *
   * The scheduler asks for topics, saturation and state several times a
   * second; recomputing a word histogram over the recent window every time,
   * for a room that had no new line, is the cost this cache exists to remove.
   * The time bucket bounds staleness for the parts that genuinely age (the
   * recency windows) without making the cache useless.
   */
  private derived = new Map<string, { shape: string; bucket: number; value: unknown }>();

  private memo<T>(key: string, now: number, bucketMs: number, compute: () => T): T {
    const bucket = Math.floor(now / bucketMs);
    const shape = this.shape();
    const hit = this.derived.get(key);
    if (hit && hit.shape === shape && hit.bucket === bucket) return hit.value as T;
    const value = compute();
    this.derived.set(key, { shape, bucket, value });
    return value;
  }

  /** How many derived recomputations the cache avoided, for the panel. */
  private derivedComputed = 0;
  private derivedAsked = 0;

  derivedCacheStats(): { asked: number; computed: number } {
    return { asked: this.derivedAsked, computed: this.derivedComputed };
  }

  // --- ingest ---------------------------------------------------------------------

  /** Ingest scraped lines. Returns how many were new. */
  ingest(rows: IngestRow[], ownLogins: Set<string>): number {
    return this.ingestDetailed(rows, ownLogins).length;
  }

  /** As `ingest`, but returns the new lines so callers can forward them. */
  ingestDetailed(rows: IngestRow[], ownLogins: Set<string>): RoomMessage[] {
    const now = Date.now();
    const added: RoomMessage[] = [];
    // The first read of a chat view brings in its whole scrollback at once.
    // That is history, not a burst: it must not start a reaction. When Twitch
    // gave no timestamps the backlog is spread over the last couple of
    // minutes rather than all stamped "now".
    const initial = this.messages.length === 0;
    const total = rows.length;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as IngestRow;
      const author = row.author.trim();
      const text = row.text.trim();
      if (!author || !text) continue;

      const key = row.id ? `id:${row.id}` : `dom:${author} ${text}`;
      if (this.seen.has(key)) {
        if (row.deleted && row.id) this.markDeleted(row.id);
        continue;
      }
      if (row.deleted) continue;
      this.seen.set(key, true);
      if (this.seen.size > SEEN_LIMIT) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }

      const login = (row.login ?? "").trim().toLowerCase() || null;
      const identityName = login ?? author.toLowerCase();
      // The badge is the stronger signal: a display name can differ in case or
      // characters from the channel login, and getting this wrong means the one
      // person in the room whose word is final reads as an ordinary viewer.
      const speaker: Speaker =
        row.isBroadcaster === true || identityName === this.broadcaster
          ? "streamer"
          : ownLogins.has(identityName)
            ? "us"
            : "viewer";

      const historical = row.isHistorical === true || (initial && row.identity !== "twitch");
      const at =
        typeof row.at === "number"
          ? row.at
          : historical && initial
            ? now - BACKLOG_SPREAD_MS * (1 - (index + 1) / total)
            : now;

      const message: RoomMessage = {
        id: row.id ?? key,
        identity: row.id ? "twitch" : "dom",
        author,
        login,
        userId: row.userId ?? null,
        text,
        at,
        speaker,
        isHistorical: historical,
        replyToId: row.replyToId ?? null,
        emotes: row.emotes && row.emotes.length > 0 ? row.emotes : undefined,
        seq: ++this.seq,
      };

      if (speaker === "us") this.verifyOwnLine(message, now);

      this.messages.push(message);
      this.byId.set(message.id, message);
      added.push(message);
      this._version += 1;

      if (row.emotes) this.observeEmotes(row.emotes, at);
      this.noteMentions(message);

      if (speaker === "us") {
        if (message.slot !== undefined) this.lastSpokeBySlot.set(message.slot, at);
        this.lastSpokeByLogin.set(identityName, at);
      } else {
        this.lastRealAt = at;
        if (speaker === "streamer") this.lastStreamerAt = at;
        if (!historical) {
          const salience = this.salienceOf(message);
          // Decisive means the moment changed: a loud line from anyone, or a
          // streamer line that denies or corrects something. An ordinary
          // streamer remark is informative, not decisive — StreamState
          // separately bumps its grounding version when a line establishes a
          // fact — so a reflex written three seconds ago is not thrown away
          // because the streamer typed "ok".
          if (salience >= 0.6 || (speaker === "streamer" && CORRECTION.test(text))) this._decisiveVersion += 1;
          this.maybeStartEvent(message, salience);
        }
      }
    }
    if (this.messages.length > LIMIT) {
      const dropped = this.messages.splice(0, this.messages.length - LIMIT);
      for (const line of dropped) this.byId.delete(line.id);
    }
    this.expireClaims(now);
    if (this.fingerprints.size > 400) this.fingerprints.clear();
    return added;
  }

  private markDeleted(id: string): void {
    const line = this.byId.get(id);
    if (!line) return;
    this.messages = this.messages.filter((m) => m !== line);
    this.byId.delete(id);
    this._version += 1;
  }

  messageById(id: string): RoomMessage | null {
    return this.byId.get(id) ?? null;
  }

  // --- claims and send integrity ------------------------------------------------

  /**
   * Record a message we are about to post. Called synchronously the moment a
   * candidate is accepted, so a second persona cannot pass the same check
   * before the first has been written down.
   */
  claim(text: string, intent: string, slot: number, login: string, planId: string | null = null, anchorId: string | null = null): string {
    const id = `c${++this.claimCounter}`;
    this.claims.push({ id, login: login.toLowerCase(), slot, text, intent, planId, anchorId, at: Date.now(), seq: ++this.seq });
    this.lastSpokeBySlot.set(slot, Date.now());
    this.lastSpokeByLogin.set(login.toLowerCase(), Date.now());
    if (this.event) this._version += 1;
    return id;
  }

  /** Undo a claim whose send was rejected by Twitch. */
  release(claimId: string): void {
    this.claims = this.claims.filter((entry) => entry.id !== claimId);
  }

  pendingClaims(): Claim[] {
    return [...this.claims];
  }

  /** Integrity events since the last drain, oldest first. */
  drainIntegrityEvents(): IntegrityEvent[] {
    const out = this.integrityQueue;
    this.integrityQueue = [];
    return out;
  }

  /**
   * One of our logins produced a line. Match it against what that login was
   * supposed to be sending, and say plainly when it does not match.
   */
  private verifyOwnLine(message: RoomMessage, now: number): void {
    const login = message.login ?? message.author.toLowerCase();
    const pending = this.claims.filter((c) => c.login === login);
    const actual = normalise(message.text);
    const exact = pending.find((c) => normalise(c.text) === actual);
    if (exact) {
      this.claims = this.claims.filter((c) => c !== exact);
      message.intent = exact.intent;
      message.slot = exact.slot;
      message.planId = exact.planId ?? undefined;
      message.anchorId = exact.anchorId ?? undefined;
      message.integrity = "verified";
      this.integrityQueue.push({
        kind: "verified", login, slot: exact.slot, expected: exact.text, actual: message.text,
        messageId: message.id, claimId: exact.id, claimAgeMs: now - exact.at, at: now,
      });
      return;
    }
    // While a claim for this login is pending, any other line from it is a
    // mismatch: we sent X and the account produced Y. The glued-message
    // signature (the claim's text inside a longer line) is the common case,
    // but a line that shares nothing with the claim is no better. The oldest
    // pending claim is the one that went out.
    const glued = pending.find((c) => {
      const wanted = normalise(c.text);
      return wanted.length >= 2 && actual.includes(wanted) && actual !== wanted;
    });
    const mismatched = glued ?? pending[0] ?? null;
    if (mismatched) {
      this.claims = this.claims.filter((c) => c !== mismatched);
      message.slot = mismatched.slot;
      message.planId = mismatched.planId ?? undefined;
      message.integrity = "mismatch";
      this.integrityQueue.push({
        kind: "mismatch", login, slot: mismatched.slot, expected: mismatched.text, actual: message.text,
        messageId: message.id, claimId: mismatched.id, claimAgeMs: now - mismatched.at, at: now,
      });
      return;
    }
    message.integrity = "unclaimed";
    this.integrityQueue.push({
      kind: "unclaimed", login, slot: null, expected: pending[0]?.text ?? null, actual: message.text,
      messageId: message.id, claimId: null, claimAgeMs: null, at: now,
    });
  }

  private expireClaims(now: number): void {
    this.claims = this.claims.filter((c) => now - c.at < CLAIM_TTL_MS);
  }

  private recent(withinMs = RECENT_MS): RoomMessage[] {
    const cutoff = Date.now() - withinMs;
    const claimed: RoomMessage[] = this.claims.map((c) => ({
      id: `claim:${c.id}`, identity: "dom", author: c.login, login: c.login, userId: null, text: c.text,
      at: c.at, speaker: "us", isHistorical: false, replyToId: null, intent: c.intent, slot: c.slot,
      planId: c.planId ?? undefined, anchorId: c.anchorId ?? undefined, seq: c.seq,
    }));
    return [...this.messages, ...claimed].filter((line) => line.at >= cutoff).sort((a, b) => a.seq - b.seq);
  }

  // --- reaction phase ----------------------------------------------------------

  /** How much a single real line looks like an event in its own right. */
  private salienceOf(message: RoomMessage): number {
    const text = message.text;
    let score = 0;
    const letters = text.replace(/[^A-Za-z]/g, "");
    if (letters.length >= 3 && letters === letters.toUpperCase()) score += 0.3;
    if (/([A-Za-z])\1{2,}/.test(text)) score += 0.15;
    if (/[!?]{2,}/.test(text)) score += 0.15;
    if (/\b(nah+|what|wtf|omg|no way|lets go+|let's go+|holy|oh my|bro+|nooo+|yooo+)\b/i.test(text)) score += 0.2;
    if (/\p{Extended_Pictographic}{2,}/u.test(text)) score += 0.15;
    if (message.speaker === "streamer") score += 0.25;
    if (this.noveltyOf(text) > 0.7 && contentWords(text).length >= 2) score += 0.15;
    return Math.min(1, score);
  }

  /**
   * An event starts when several real people react within a few seconds, or
   * when one line is salient enough by itself.
   */
  private maybeStartEvent(message: RoomMessage, salience: number): void {
    const now = message.at;
    const burst = this.messages.filter(
      (line) => line.speaker === "viewer" && now - line.at <= 5_000 && line.seq > (this.event?.seqAt ?? 0),
    );
    const distinct = new Set(burst.map((line) => (line.login ?? line.author).toLowerCase())).size;
    const baseline = this.messages.filter((line) => line.speaker === "viewer" && now - line.at <= 120_000).length / 120;
    const burstRate = burst.length / 5;
    const crowd = distinct >= 3 && burstRate >= Math.max(0.4, baseline * 3);
    if (!crowd && salience < 0.6) return;
    const strength = Math.min(1, Math.max(salience, crowd ? 0.5 + Math.min(0.5, distinct / 10) : 0));
    if (this.event && now - this.event.at < SPIKE_MS && strength <= this.event.salience) return;
    this.event = { at: now, id: message.id, salience: strength, seqAt: message.seq, pileOnUsed: false };
    if (crowd && message.speaker !== "streamer" && salience < 0.6) this._decisiveVersion += 1;
  }

  /** Lets StreamState mark an event from an out-of-band source (a transcript). */
  markEvent(salience: number, at = Date.now()): void {
    if (this.event && at - this.event.at < SPIKE_MS && salience <= this.event.salience) return;
    this.event = { at, id: null, salience: Math.min(1, Math.max(0, salience)), seqAt: this.seq, pileOnUsed: false };
    this._decisiveVersion += 1;
  }

  reaction(now = Date.now()): ReactionState {
    if (!this.event || now - this.event.at > DECAY_MS) {
      return { phase: "idle", eventAt: null, eventId: null, salience: 0, reactions: 0, ourReactions: 0, pileOnUsed: false };
    }
    const event = this.event;
    const age = now - event.at;
    const phase: Phase = age < SPIKE_MS ? "spike" : age < ELABORATION_MS ? "elaboration" : "decay";
    const since = this.recent().filter((line) => line.seq > event.seqAt);
    return {
      phase,
      eventAt: event.at,
      eventId: event.id,
      salience: event.salience,
      reactions: since.length,
      ourReactions: since.filter((line) => line.speaker === "us").length,
      pileOnUsed: event.pileOnUsed,
    };
  }

  markPileOnUsed(): void {
    if (this.event) this.event.pileOnUsed = true;
  }

  // --- emotes -------------------------------------------------------------------

  observeEmotes(codes: string[], at = Date.now()): void {
    for (const code of codes) {
      const clean = code.trim();
      if (!clean || /\s/.test(clean)) continue;
      const entry = this.emotes.get(clean);
      if (entry) {
        entry.count += 1;
        entry.lastSeenAt = at;
      } else {
        this.emotes.set(clean, { code: clean, count: 1, lastSeenAt: at });
      }
    }
  }

  /** Emote codes that have genuinely rendered in this channel, commonest first. */
  observedEmotes(): ObservedEmote[] {
    return [...this.emotes.values()].sort((a, b) => b.count - a.count);
  }

  seedEmotes(entries: ObservedEmote[]): void {
    for (const entry of entries) {
      if (!this.emotes.has(entry.code)) this.emotes.set(entry.code, { ...entry });
    }
  }

  // --- social state -------------------------------------------------------------

  private noteMentions(message: RoomMessage): void {
    for (const match of message.text.matchAll(/(?:^|\s)@([A-Za-z0-9_]{3,25})/g)) {
      const to = (match[1] ?? "").toLowerCase();
      if (!to) continue;
      this.mentions.push({ from: (message.login ?? message.author).toLowerCase(), to, at: message.at });
    }
    if (this.mentions.length > 60) this.mentions = this.mentions.slice(-60);
  }

  /** Whether someone mentioned this login recently, and who. */
  mentionedRecently(login: string, withinMs = 3 * 60_000, now = Date.now()): { from: string; at: number } | null {
    const target = login.toLowerCase();
    for (let i = this.mentions.length - 1; i >= 0; i -= 1) {
      const m = this.mentions[i];
      if (!m) continue;
      if (now - m.at > withinMs) break;
      if (m.to === target && m.from !== target) return { from: m.from, at: m.at };
    }
    return null;
  }

  /** Who our accounts have been addressing lately. */
  recentTargets(limit = 6): ("streamer" | "viewer" | "room")[] {
    return this.recent()
      .filter((line) => line.speaker === "us" && line.intent)
      .slice(-limit)
      .map((line) =>
        line.intent === "ask_streamer" || line.intent === "request" || line.intent === "tease"
          ? "streamer"
          : line.intent === "reply_to_viewer" || line.intent === "ask_chat"
            ? "viewer"
            : "room",
      );
  }

  /** Whether the streamer wrote anything after a given viewer's newest line. */
  streamerAnswered(author: string): boolean {
    const target = author.toLowerCase();
    const lines = this.recent(2 * 60_000);
    const index = lines.map((line) => (line.login ?? line.author).toLowerCase()).lastIndexOf(target);
    if (index === -1) return false;
    return lines.slice(index + 1).some((line) => line.speaker === "streamer");
  }

  // --- opportunity signals --------------------------------------------------------

  sinceRealMs(now = Date.now()): number | null {
    return this.lastRealAt === null ? null : now - this.lastRealAt;
  }

  sinceStreamerMs(now = Date.now()): number | null {
    return this.lastStreamerAt === null ? null : now - this.lastStreamerAt;
  }

  /** How new a line is relative to the ten before it: 1 shares nothing, 0 repeats them. */
  noveltyOf(text: string, window = 10): number {
    const prior = this.messages.slice(-window - 1, -1);
    const words = new Set(contentWords(text));
    if (words.size === 0) return 0;
    let best = 0;
    for (const line of prior) {
      const overlap = jaccard(words, new Set(contentWords(line.text)));
      if (overlap > best) best = overlap;
    }
    return 1 - best;
  }

  /** Real lines (not ours) that arrived after a given sequence number. */
  realLinesSince(seq: number): RoomMessage[] {
    return this.messages.filter((line) => line.seq > seq && line.speaker !== "us");
  }

  /**
   * Everything that arrived after `seq`, oldest first, capped. When more than
   * `limit` arrived the oldest are dropped and the count reported, so a model
   * that fell behind sees the newest lines and knows it skipped some.
   */
  eventsSince(seq: number, limit = 40): { lines: RoomMessage[]; omitted: number } {
    const all = this.messages.filter((line) => line.seq > seq);
    if (all.length <= limit) return { lines: all, omitted: 0 };
    return { lines: all.slice(-limit), omitted: all.length - limit };
  }

  /** The most recent lines, for initialising a fresh model session. */
  snapshotLines(limit = 14): RoomMessage[] {
    return this.messages.slice(-limit);
  }

  /**
   * Low-information lines: emotes, laughs, one-word reactions. Their arrival
   * while we were generating does not make a considered message stale.
   */
  static isLowInformation(text: string): boolean {
    const words = text.trim().split(/\s+/);
    if (words.length <= 2) return true;
    return contentWords(text).length === 0;
  }

  // --- derived state ----------------------------------------------------------------

  /** Distinct real people (the streamer counts) talking inside the window. */
  activeChatters(withinMs: number): number {
    return this.activeChatterNames(withinMs).length;
  }

  activeChatterNames(withinMs: number): string[] {
    const seen = new Map<string, string>();
    for (const line of this.recent(withinMs)) {
      if (line.speaker === "us") continue;
      seen.set((line.login ?? line.author).toLowerCase(), line.author);
    }
    return [...seen.values()];
  }

  energy(): Energy {
    const window = 30_000;
    const count = this.recent(window).length;
    const perSecond = count / (window / 1000);
    if (perSecond < 0.2) return "quiet";
    if (perSecond < 1) return "steady";
    if (perSecond < 3) return "busy";
    return "chaotic";
  }

  /** What the room is talking about, strongest first. */
  topics(limit = 5): { term: string; count: number }[] {
    return this.memo(`topics:${limit}`, Date.now(), 2_000, () => this.computeTopics(limit));
  }

  private computeTopics(limit: number): { term: string; count: number }[] {
    const recent = this.recent();
    const scores = new Map<string, number>();
    const counts = new Map<string, number>();
    recent.forEach((line, index) => {
      const recency = (index + 1) / recent.length;
      const weight = recency * (line.speaker === "streamer" ? 2.5 : 1);
      for (const word of new Set(contentWords(line.text))) {
        scores.set(word, (scores.get(word) ?? 0) + weight);
        counts.set(word, (counts.get(word) ?? 0) + 1);
      }
    });
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([term]) => ({ term, count: counts.get(term) ?? 0 }));
  }

  /** Share of recent messages that came from our own accounts. */
  ourShare(window = 12): number {
    const recent = this.recent().slice(-window);
    if (recent.length === 0) return 0;
    return recent.filter((line) => line.speaker === "us").length / recent.length;
  }

  /** How thoroughly the current topic has been worked over by questions. */
  saturation(): { topic: string | null; covered: string[]; questions: number; saturated: boolean } {
    return this.memo("saturation", Date.now(), 1_000, () => this.computeSaturation());
  }

  private computeSaturation(): { topic: string | null; covered: string[]; questions: number; saturated: boolean } {
    const leading = this.topics(1)[0]?.term ?? null;
    const recent = this.recent(3 * 60 * 1000);
    const covered = new Set<string>();
    let questions = 0;
    for (const line of recent) {
      if (line.speaker === "streamer") continue;
      if (!isQuestion(line.text)) continue;
      questions += 1;
      for (const concept of conceptsOf(line.text)) covered.add(concept);
    }
    return { topic: leading, covered: [...covered], questions, saturated: covered.size >= 3 || questions >= 4 };
  }

  /** Share of recent non-streamer messages that are questions. */
  questionRatio(window = 12): number {
    const recent = this.recent()
      .filter((line) => line.speaker !== "streamer")
      .slice(-window);
    if (recent.length === 0) return 0;
    return recent.filter((line) => isQuestion(line.text)).length / recent.length;
  }

  /** Questions nobody — least of all the streamer — has answered yet. */
  openQuestions(): string[] {
    const recent = this.recent(2 * 60 * 1000);
    const open: string[] = [];
    for (let i = 0; i < recent.length; i += 1) {
      const line = recent[i];
      if (!line || line.speaker === "streamer" || !isQuestion(line.text)) continue;
      const answered = recent.slice(i + 1).some((later) => later.speaker === "streamer");
      if (!answered) open.push(line.text);
    }
    return open.slice(-4);
  }

  /** The newest line from someone who is not one of our accounts. */
  latestRealLine(): (RoomMessage & { ageMs: number; streamer: boolean }) | null {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const line = this.messages[i];
      if (!line || line.speaker === "us") continue;
      return { ...line, ageMs: Date.now() - line.at, streamer: line.speaker === "streamer" };
    }
    return null;
  }

  /** Recent real lines with identity, newest last, inside a window. */
  recentRealLines(limit = 8, withinMs = 90_000, now = Date.now()): RoomMessage[] {
    return this.messages
      .filter((line) => line.speaker !== "us" && now - line.at <= withinMs)
      .slice(-limit);
  }

  /** Recent lines from real people only, as text, newest last. */
  realLines(limit = 6): string[] {
    return this.recent()
      .filter((line) => line.speaker !== "us")
      .slice(-limit)
      .map((line) => `${line.author}${line.speaker === "streamer" ? " [STREAMER]" : ""}: ${line.text}`);
  }

  /** What the streamer themselves has said lately. */
  streamerLines(limit = 4): RoomMessage[] {
    return this.recent()
      .filter((line) => line.speaker === "streamer")
      .slice(-limit);
  }

  /** Intents our own accounts have used recently, newest last. */
  recentIntents(limit = 10): string[] {
    return this.recent()
      .filter((line) => line.speaker === "us" && line.intent)
      .slice(-limit)
      .map((line) => line.intent as string);
  }

  /** Our own recent messages (claimed or landed), newest last. */
  ourRecent(limit = 8): RoomMessage[] {
    return this.recent()
      .filter((line) => line.speaker === "us")
      .slice(-limit);
  }

  /** Real-line ids our recent messages were anchored to. */
  anchorsUsed(withinMs = 120_000, now = Date.now()): Set<string> {
    const used = new Set<string>();
    for (const line of this.recent(withinMs)) {
      if (line.speaker === "us" && line.anchorId && now - line.at <= withinMs) used.add(line.anchorId);
    }
    return used;
  }

  lastSpokeAt(slot: number): number | null {
    return this.lastSpokeBySlot.get(slot) ?? null;
  }

  lastSpokeAtLogin(login: string): number | null {
    return this.lastSpokeByLogin.get(login.toLowerCase()) ?? null;
  }

  /** The compact state the planner and the prompt both read. */
  state(now = Date.now()): RoomState {
    this.derivedAsked += 1;
    return this.memo("state", now, 1_000, () => {
      this.derivedComputed += 1;
      return this.computeState(now);
    });
  }

  private computeState(now: number): RoomState {
    const reaction = this.reaction(now);
    const saturation = this.saturation();
    return {
      energy: this.energy(),
      phase: reaction.phase,
      salience: reaction.salience,
      activeChatters: this.activeChatters(5 * 60_000),
      ourShare: this.ourShare(),
      topics: this.topics(4).map((t) => t.term),
      openQuestions: this.openQuestions(),
      coveredConcepts: saturation.covered,
      saturated: saturation.saturated,
      questionRatio: this.questionRatio(),
    };
  }

  private fingerprintOf(text: string): Float32Array | null {
    const key = normalise(text);
    if (this.fingerprints.has(key)) return this.fingerprints.get(key) ?? null;
    const fp = fingerprint(text);
    this.fingerprints.set(key, fp);
    return fp;
  }

  /**
   * Duplicate detection, cheapest first, against **the whole room** rather
   * than only our own messages. `options.pileOn` allows one exact echo of a
   * real viewer's short token during a spike or elaboration, once per event.
   */
  isDuplicate(candidate: string, intent: string, options: { pileOn?: boolean } = {}): DuplicateVerdict {
    const recent = this.recent(2 * 60 * 1000);
    const normal = normalise(candidate);
    if (normal === "") return { duplicate: true, level: "exact", score: 1 };

    const candidateWords = new Set(normal.split(" "));
    const candidateContent = new Set(contentWords(candidate));
    const candidateConcepts = conceptsOf(candidate);
    const candidateIsQuestion = isQuestion(candidate);
    const candidateShort = candidateWords.size <= 2;
    const candidateFp = candidateContent.size >= 3 || (candidateIsQuestion && candidateContent.size >= 2) ? this.fingerprintOf(candidate) : null;

    let worst: DuplicateVerdict = { duplicate: false, score: 0 };
    const note = (level: DuplicateLevel, score: number, against: string) => {
      if (score > worst.score) worst = { duplicate: true, level, score, against };
    };

    const reaction = this.reaction();
    const pileOnOpen =
      options.pileOn === true &&
      candidateShort &&
      !reaction.pileOnUsed &&
      (reaction.phase === "spike" || reaction.phase === "elaboration");

    const now = Date.now();
    for (const line of recent) {
      const otherNormal = normalise(line.text);

      // A. Exact, once stretching and punctuation are stripped.
      if (otherNormal === normal) {
        if (pileOnOpen && line.speaker === "viewer") {
          const ours = recent.some((l) => l.speaker === "us" && normalise(l.text) === normal);
          if (!ours) {
            worst = { duplicate: false, score: Math.max(worst.score, 0.5), against: line.text, pileOn: true };
            continue;
          }
        }
        // A one- or two-word reaction is said many times a minute by many
        // people in any real room. Matching a real viewer's "lol" from ninety
        // seconds ago is not a repeat; our own side saying it twice in a
        // minute, or anyone saying it in the last few seconds, is.
        if (candidateShort) {
          const age = now - line.at;
          const oursRecently = line.speaker === "us" && age < 90_000;
          const anyoneJustNow = age < 20_000;
          if (!oursRecently && !anyoneJustNow) continue;
        }
        note("exact", 1, line.text);
        continue;
      }

      // B. Near-text: mostly the same words in mostly the same order.
      const otherWords = new Set(otherNormal.split(" "));
      if (candidateWords.size >= MIN_OVERLAP_WORDS && otherWords.size >= MIN_OVERLAP_WORDS) {
        const textScore = jaccard(candidateWords, otherWords);
        if (textScore >= 0.6) note("near-text", textScore, line.text);
      }

      // C. Semantic: different wording, same content words.
      const otherContent = new Set(contentWords(line.text));
      if (candidateContent.size >= MIN_OVERLAP_WORDS && otherContent.size >= MIN_OVERLAP_WORDS) {
        const contentScore = jaccard(candidateContent, otherContent);
        if (contentScore >= 0.5) note("semantic", contentScore, line.text);
      }

      // C'. Paraphrase: local fingerprint similarity, longer messages and questions only.
      if (candidateFp && (otherContent.size >= 3 || (isQuestion(line.text) && otherContent.size >= 2))) {
        const otherFp = this.fingerprintOf(line.text);
        if (otherFp) {
          const similarity = cosine(candidateFp, otherFp);
          if (similarity >= FINGERPRINT_THRESHOLD) note("paraphrase", similarity, line.text);
        }
      }

      // D. Conversational: two questions about the same concept.
      if (candidateIsQuestion && isQuestion(line.text)) {
        const shared = conceptsOf(line.text);
        const overlap = jaccard(candidateConcepts, shared);
        if (overlap >= 0.5 && candidateConcepts.size > 0) note("conversational", overlap, line.text);
      }
    }

    // The behaviour class, against what our accounts have just done.
    if (SATURATING_INTENTS.has(intent)) {
      const used = this.recentIntents(6);
      if (used.includes(intent)) note("conversational", 0.9, `an account already did "${intent}"`);
    }

    if (!worst.duplicate && worst.pileOn && this.event) this.event.pileOnUsed = true;
    return worst;
  }
}
