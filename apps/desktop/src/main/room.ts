/**
 * One shared view of the room that every persona reads from.
 *
 * The accounts used to be independent: each held its own slice of chat and
 * decided alone, which is why several of them asked the streamer the same thing
 * in different words within a few seconds. Everything about what has been said,
 * asked, joked about and covered now lives here, and every decision consults it.
 *
 * Nothing in this file calls a model. It is all deterministic bookkeeping, so
 * it can run on every tick and gate the expensive call rather than following it.
 */

export type Speaker = "streamer" | "viewer" | "us";

export interface RoomMessage {
  author: string;
  text: string;
  at: number;
  speaker: Speaker;
  /** Set for our own messages: the behaviour class derived after generation. */
  intent?: string;
  /** Slot that posted it, for our own messages. */
  slot?: number;
  /** Emote codes that rendered as images in this line, when the DOM said so. */
  emotes?: string[];
  /** Monotonic sequence number, so "what arrived since" is a comparison. */
  seq: number;
}

export interface IngestRow {
  author: string;
  text: string;
  isBroadcaster?: boolean;
  emotes?: string[];
  /** Twitch does not expose one; the app stamps ingest time. Tests may set it. */
  at?: number;
}

/** How far back "recent" reaches for topic and repetition purposes. */
const RECENT_MS = 4 * 60 * 1000;
/** Hard cap on retained history. */
const LIMIT = 250;
/** Seen-key memory, so pruned lines cannot be re-ingested from a scrape. */
const SEEN_LIMIT = 4000;
/** How many messages the digest quotes verbatim. */
const VERBATIM = 10;
/** How far into the past the initial scrollback is assumed to stretch. */
const BACKLOG_SPREAD_MS = 2 * 60 * 1000;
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
 * is that the model is shown what has already been covered and told not to
 * repeat it. The trigram fingerprint below catches the paraphrases this misses.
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

/** True for anything shaped like a question, with or without a question mark. */
export function isQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.includes("?")) return true;
  if (/\bor\s+(nah|not|what)\b/i.test(trimmed)) return true;
  // A leading vocative ("chat what game is this") does not stop it being one.
  const bare = trimmed.replace(/^(chat|bro|yo|wait|so|ok|hey|guys|streamer)[,\s]+/i, "");
  return /^(who|what|whats|when|where|why|how|which|is|are|was|were|do|does|did|can|could|will|would|any|anyone|u |you )\b/i.test(
    bare,
  );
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
 * The one concept a question is mainly about.
 *
 * The concept map is coarse — "did you go alone or with friends" touches
 * `location` through "go" as well as `company` — so a ledger lookup against
 * every concept a question brushes would close questions that were never
 * answered. The question word decides where there is one; otherwise the
 * concept with the most markers.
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

/**
 * Overlap as a share of everything either message used.
 *
 * The denominator was `Math.min(a.size, b.size)`, which is the overlap
 * coefficient rather than Jaccard: a one-word message scored a perfect 1.0
 * against any longer line that happened to contain that word, so "rip" was an
 * exact duplicate of "rip flowers need a whole bouquet" and almost every short
 * reaction was thrown away after it had already been paid for.
 */
const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return shared / (a.size + b.size - shared);
};

/**
 * Emoji survive this deliberately. Stripping them would flatten every
 * emote-only message to the empty string, and empty compares equal to empty —
 * every reaction emoji would then look like an exact duplicate of every other.
 */
export const normalise = (text: string): string =>
  text
    .toLowerCase()
    .replace(/([a-z])\1{2,}/g, "$1")
    .replace(/[^\p{L}\p{N}\p{Extended_Pictographic} ]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

// --- local semantic fingerprint -------------------------------------------------

/**
 * A cheap local semantic representation for longer messages and questions.
 *
 * Content words are stemmed crudely and hashed as character trigrams into a
 * small dense vector; cosine similarity between two vectors survives word
 * order, inflection ("enjoyed"/"enjoy") and one substituted word, which is
 * exactly the paraphrase family the concept map cannot see. It costs
 * microseconds, needs no model, no download and no native code.
 *
 * It is never applied to short reactions: two people typing "lol" or "W" are
 * a crowd, not a duplicate. Exact matching handles those separately.
 */
const FP_DIMENSIONS = 256;

const stem = (word: string): string =>
  word
    .replace(/(able|ing|edly|ed|ies|es|s|ly|er)$/i, "")
    .replace(/'/g, "");

export function fingerprint(text: string): Float32Array | null {
  const words = contentWords(text).map(stem).filter((w) => w.length > 1);
  if (words.length === 0) return null;
  const vector = new Float32Array(FP_DIMENSIONS);
  for (const word of words) {
    const padded = ` ${word} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      // FNV-1a over the trigram.
      let hash = 0x811c9dc5;
      for (let k = i; k < i + 3; k += 1) {
        hash ^= padded.charCodeAt(k);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      const slot = hash % FP_DIMENSIONS;
      vector[slot] = (vector[slot] ?? 0) + 1;
    }
    // Whole-word feature, weighted so a shared word counts more than a
    // shared trigram.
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

/**
 * Similarity above which two longer messages say the same thing. Set from
 * the pairs in `simulate-behaviour.cjs`: paraphrases with a shared root land
 * around 0.6–0.7, unrelated observations under 0.2.
 */
export const FINGERPRINT_THRESHOLD = 0.6;

/**
 * Intents that take a conversational turn, rather than react to one.
 *
 * Two people reacting, joking or hyping about the same moment is a crowd
 * behaving normally. Two people asking the streamer something in quick
 * succession is an interview.
 */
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
  /** When the current event fired, or null when idle. */
  eventAt: number | null;
  /** 0–1 how big the event looked. */
  salience: number;
  /** Messages (anyone's) since the event fired. */
  reactions: number;
  /** Our own messages since the event fired. */
  ourReactions: number;
  /** Whether one of our accounts has already echoed a viewer's token this event. */
  pileOnUsed: boolean;
}

const SPIKE_MS = 8_000;
const ELABORATION_MS = 25_000;
const DECAY_MS = 60_000;

/** Emote codes the room has actually rendered, with when. */
export interface ObservedEmote {
  code: string;
  count: number;
  lastSeenAt: number;
}

export class Room {
  private messages: RoomMessage[] = [];
  /** Text we have already decided to send, before Twitch confirms it. */
  private claimed: RoomMessage[] = [];
  /**
   * author+text keys already ingested, kept well beyond the retained window.
   * Twitch exposes no message id, and a line that has been pruned from
   * `messages` must not come back as new on the next scrape.
   */
  private seen = new Map<string, true>();
  private seq = 0;
  /** Bumped on every ingested line. */
  private _version = 0;
  /**
   * Bumped only when something that changes the meaning of the moment
   * arrives: any streamer line, or a real line salient enough to be an event.
   * Four low-information emotes do not move this; one correction does.
   */
  private _decisiveVersion = 0;
  private lastRealAt: number | null = null;
  private lastStreamerAt: number | null = null;
  private event: { at: number; salience: number; seqAt: number; pileOnUsed: boolean } | null = null;
  private emotes = new Map<string, ObservedEmote>();
  /** Who mentioned whom, newest last. Lightweight social state. */
  private mentions: { from: string; to: string; at: number }[] = [];
  /** Fingerprints cached by normalised text so repeated checks are free. */
  private fingerprints = new Map<string, Float32Array | null>();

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

  /** Ingest lines scraped from the Twitch DOM. Returns how many were new. */
  ingest(rows: IngestRow[], ownLogins: Set<string>): number {
    return this.ingestDetailed(rows, ownLogins).length;
  }

  /** As `ingest`, but returns the new lines so callers can forward them. */
  ingestDetailed(rows: IngestRow[], ownLogins: Set<string>): RoomMessage[] {
    const now = Date.now();
    const added: RoomMessage[] = [];
    // The first read of a chat view brings in its whole scrollback at once.
    // That is history, not a burst: it must not start a reaction, and it must
    // not all be stamped "now" — thirty lines arriving at once would read as
    // a chaotic room and a streamer who just spoke. Twitch exposes no
    // timestamps, so the backlog is spread over the last couple of minutes,
    // newest last; a guess, but a far smaller one than "all just now".
    const backlog = this.messages.length === 0;
    const total = rows.length;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] as IngestRow;
      const author = row.author.trim();
      const text = row.text.trim();
      if (!author || !text) continue;
      // Twitch exposes no message id, so identity is author+text. A genuine
      // repeat of the same line by the same person collapses into one, which
      // only ever under-counts.
      const key = `${author} ${text}`;
      if (this.seen.has(key)) continue;
      this.seen.set(key, true);
      if (this.seen.size > SEEN_LIMIT) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }

      const lower = author.toLowerCase();
      // The badge is the stronger signal: a display name can differ in case or
      // characters from the channel login, and getting this wrong means the one
      // person in the room whose word is final reads as an ordinary viewer.
      const speaker: Speaker =
        row.isBroadcaster === true || lower === this.broadcaster
          ? "streamer"
          : ownLogins.has(lower)
            ? "us"
            : "viewer";

      // Our own line coming back from the DOM carries the intent we recorded
      // when we claimed it, so the intent history survives the round trip.
      const claim = this.claimed.find((entry) => normalise(entry.text) === normalise(text));
      if (claim) this.claimed = this.claimed.filter((entry) => entry !== claim);

      const at = row.at ?? (backlog ? now - BACKLOG_SPREAD_MS * (1 - (index + 1) / total) : now);
      const message: RoomMessage = {
        author,
        text,
        at,
        speaker,
        intent: claim?.intent,
        slot: claim?.slot,
        emotes: row.emotes && row.emotes.length > 0 ? row.emotes : undefined,
        seq: ++this.seq,
      };
      this.messages.push(message);
      added.push(message);
      this._version += 1;

      if (row.emotes) this.observeEmotes(row.emotes, at);
      this.noteMentions(message);

      if (speaker !== "us") {
        this.lastRealAt = at;
        if (speaker === "streamer") this.lastStreamerAt = at;
        if (!backlog) {
          const salience = this.salienceOf(message);
          // Decisive means the moment changed: a loud line from anyone, or a
          // streamer line that denies or corrects something. An ordinary
          // streamer remark is informative, not decisive — StreamState
          // separately bumps its grounding version when a line establishes
          // a fact — so a reflex written three seconds ago is not thrown
          // away because the streamer typed "ok".
          if (salience >= 0.6 || (speaker === "streamer" && CORRECTION.test(text))) this._decisiveVersion += 1;
          this.maybeStartEvent(message, salience);
        }
      }
    }
    if (this.messages.length > LIMIT) this.messages = this.messages.slice(-LIMIT);
    // Claims that never showed up in chat still count as said for a while.
    this.claimed = this.claimed.filter((entry) => now - entry.at < 60_000);
    if (this.fingerprints.size > 400) this.fingerprints.clear();
    return added;
  }

  /**
   * Record a message we are about to post. Called synchronously the moment a
   * candidate is accepted, so a second persona cannot pass the same check
   * before the first has been written down.
   */
  claim(text: string, intent: string, slot: number, author: string): void {
    this.claimed.push({ author, text, at: Date.now(), speaker: "us", intent, slot, seq: ++this.seq });
    if (this.event) {
      // Our own reaction counts toward "has the room reacted enough".
      this._version += 1;
    }
  }

  /** Undo a claim whose send was rejected by Twitch. */
  release(text: string): void {
    const index = this.claimed.findIndex((entry) => entry.text === text);
    if (index !== -1) this.claimed.splice(index, 1);
  }

  private recent(withinMs = RECENT_MS): RoomMessage[] {
    const cutoff = Date.now() - withinMs;
    return [...this.messages, ...this.claimed].filter((line) => line.at >= cutoff).sort((a, b) => a.seq - b.seq);
  }

  get size(): number {
    return this.messages.length;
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
    // Novelty: a line sharing almost nothing with the last few is new information.
    if (this.noveltyOf(text) > 0.7 && contentWords(text).length >= 2) score += 0.15;
    return Math.min(1, score);
  }

  /**
   * An event starts when several real people react within a few seconds, or
   * when one line is salient enough by itself. Most lines are neither, and
   * most chat stays ordinary, which is the point.
   */
  private maybeStartEvent(message: RoomMessage, salience: number): void {
    const now = message.at;
    // The crowd is the viewers. The streamer's own line is the trigger, not
    // part of the reaction to it.
    const burst = this.messages.filter(
      (line) => line.speaker === "viewer" && now - line.at <= 5_000 && line.seq > (this.event?.seqAt ?? 0),
    );
    const distinct = new Set(burst.map((line) => line.author.toLowerCase())).size;
    const baseline = this.messages.filter((line) => line.speaker === "viewer" && now - line.at <= 120_000).length / 120;
    const burstRate = burst.length / 5;
    const crowd = distinct >= 3 && burstRate >= Math.max(0.4, baseline * 3);
    if (!crowd && salience < 0.6) return;
    const strength = Math.min(1, Math.max(salience, crowd ? 0.5 + Math.min(0.5, distinct / 10) : 0));
    // Inside an existing spike, a bigger trigger restarts it; otherwise it is
    // part of the same reaction and must not extend it indefinitely.
    if (this.event && now - this.event.at < SPIKE_MS && strength <= this.event.salience) return;
    this.event = { at: now, salience: strength, seqAt: message.seq, pileOnUsed: false };
    // A reaction starting is decisive: a considered message written before it
    // is a message about a moment that has just been replaced.
    if (crowd && message.speaker !== "streamer" && salience < 0.6) this._decisiveVersion += 1;
  }

  /** Lets StreamState mark an event from an out-of-band source (a transcript). */
  markEvent(salience: number, at = Date.now()): void {
    if (this.event && at - this.event.at < SPIKE_MS && salience <= this.event.salience) return;
    this.event = { at, salience: Math.min(1, Math.max(0, salience)), seqAt: this.seq, pileOnUsed: false };
    this._decisiveVersion += 1;
  }

  reaction(now = Date.now()): ReactionState {
    if (!this.event || now - this.event.at > DECAY_MS) {
      return { phase: "idle", eventAt: null, salience: 0, reactions: 0, ourReactions: 0, pileOnUsed: false };
    }
    const event = this.event;
    const age = now - event.at;
    const phase: Phase = age < SPIKE_MS ? "spike" : age < ELABORATION_MS ? "elaboration" : "decay";
    const since = [...this.messages, ...this.claimed].filter((line) => line.seq > event.seqAt);
    return {
      phase,
      eventAt: event.at,
      salience: event.salience,
      reactions: since.length,
      ourReactions: since.filter((line) => line.speaker === "us").length,
      pileOnUsed: event.pileOnUsed,
    };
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

  /** Seeds the cache from a previous session. Revalidated by being re-observed. */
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
      this.mentions.push({ from: message.author.toLowerCase(), to, at: message.at });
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

  /**
   * Who our accounts have been addressing lately, so the next message does not
   * make a fourth consecutive streamer-directed remark.
   */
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
    const index = lines.map((line) => line.author.toLowerCase()).lastIndexOf(target);
    if (index === -1) return false;
    return lines.slice(index + 1).some((line) => line.speaker === "streamer");
  }

  // --- opportunity signals --------------------------------------------------------

  /** Seconds since a real person last spoke, or null. */
  sinceRealMs(now = Date.now()): number | null {
    return this.lastRealAt === null ? null : now - this.lastRealAt;
  }

  sinceStreamerMs(now = Date.now()): number | null {
    return this.lastStreamerAt === null ? null : now - this.lastStreamerAt;
  }

  /**
   * How new the latest real line is relative to the ten before it: 1 shares
   * nothing, 0 repeats them. Cheap word-set overlap; enough to tell a fresh
   * subject from another "lol".
   */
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

  /** Real lines (not ours) that arrived after a given room version. */
  realLinesSince(seq: number): RoomMessage[] {
    return this.messages.filter((line) => line.seq > seq && line.speaker !== "us");
  }

  /** The current sequence number, for "what arrived after this" comparisons. */
  get cursor(): number {
    return this.seq;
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

  /**
   * Distinct real people talking in chat inside the window.
   *
   * The streamer counts. They are a person typing in the room, and on a small
   * channel they are often the main one — gating on viewers alone meant a
   * channel where the broadcaster does the talking never reached the minimum
   * and auto mode never posted. Only our own accounts are excluded, which is
   * the whole point of the setting.
   */
  activeChatters(withinMs: number): number {
    return this.activeChatterNames(withinMs).length;
  }

  activeChatterNames(withinMs: number): string[] {
    const seen = new Map<string, string>();
    for (const line of this.recent(withinMs)) {
      if (line.speaker === "us") continue;
      seen.set(line.author.toLowerCase(), line.author);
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

  /**
   * What the room is talking about, strongest first.
   *
   * Scored rather than merely counted: later messages weigh more, and the
   * streamer weighs more than a viewer, because the streamer is what the room
   * is reacting to.
   */
  topics(limit = 5): { term: string; count: number }[] {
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

  /**
   * How thoroughly the current topic has been worked over: distinct concepts
   * already raised *by questions*, not raw message count.
   */
  saturation(): { topic: string | null; covered: string[]; questions: number; saturated: boolean } {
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
    return {
      topic: leading,
      covered: [...covered],
      questions,
      saturated: covered.size >= 3 || questions >= 4,
    };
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
  latestRealLine(): { author: string; text: string; ageMs: number; streamer: boolean } | null {
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      const line = this.messages[i];
      if (!line || line.speaker === "us") continue;
      return {
        author: line.author,
        text: line.text,
        ageMs: Date.now() - line.at,
        streamer: line.speaker === "streamer",
      };
    }
    return null;
  }

  /** Recent lines from real people only, newest last. */
  realLines(limit = 6): string[] {
    return this.recent()
      .filter((line) => line.speaker !== "us")
      .slice(-limit)
      .map((line) => `${line.author}${line.speaker === "streamer" ? " [STREAMER]" : ""}: ${line.text}`);
  }

  /** What the streamer themselves has said lately: the room's source of fact. */
  streamerLines(limit = 4): string[] {
    return this.recent()
      .filter((line) => line.speaker === "streamer")
      .slice(-limit)
      .map((line) => line.text);
  }

  /** Intents our own accounts have used recently, newest last. */
  recentIntents(limit = 10): string[] {
    return this.recent()
      .filter((line) => line.speaker === "us" && line.intent)
      .slice(-limit)
      .map((line) => line.intent as string);
  }

  /** Our own recent messages, newest last. */
  ourRecent(limit = 8): RoomMessage[] {
    return this.recent()
      .filter((line) => line.speaker === "us")
      .slice(-limit);
  }

  lastSpokeAt(slot: number): number | null {
    const mine = [...this.messages, ...this.claimed].filter((line) => line.slot === slot);
    return mine.length > 0 ? (mine[mine.length - 1]?.at ?? null) : null;
  }

  /**
   * The most recent lines, verbatim, for the tail of the prompt. Our own lines
   * are labelled, or a detail one account invented becomes something the next
   * account reacts to as fact.
   */
  verbatim(limit = VERBATIM): string[] {
    return this.recent()
      .slice(-limit)
      .map((line) => {
        const tag =
          line.speaker === "streamer"
            ? " [STREAMER]"
            : line.speaker === "us"
              ? " [one of your accounts]"
              : "";
        return `${line.author}${tag}: ${line.text}`;
      });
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
   * than only our own messages. A real viewer asking something has to
   * suppress our near-identical version of it just as much as one of our own
   * accounts would.
   *
   * `options.pileOn` allows one exact echo of a *real viewer's* short token
   * during a spike or elaboration, once per event, and marks it as used. That
   * is what convergence looks like: one account joins the pile, the rest do
   * something else.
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
        // Convergence: echoing a real viewer's reflex once, during a spike,
        // is what a crowd does. Echoing our own side is what a script does.
        if (pileOnOpen && line.speaker === "viewer") {
          const ours = recent.some((l) => l.speaker === "us" && normalise(l.text) === normal);
          if (!ours) {
            worst = { duplicate: false, score: Math.max(worst.score, 0.5), against: line.text, pileOn: true };
            continue;
          }
        }
        // A one- or two-word reaction is said many times a minute by many
        // people in any real room ("lol" is the commonest exact message in
        // the corpus). Matching a real viewer's "lol" from ninety seconds
        // ago is not a repeat; our own side saying it twice in a minute, or
        // anyone saying it in the last few seconds, is.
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

      // C'. Paraphrase: local fingerprint similarity, longer messages and
      //     questions only. Never applied to reflexes.
      if (candidateFp && (otherContent.size >= 3 || (isQuestion(line.text) && otherContent.size >= 2))) {
        const otherFp = this.fingerprintOf(line.text);
        if (otherFp) {
          const similarity = cosine(candidateFp, otherFp);
          if (similarity >= FINGERPRINT_THRESHOLD) note("paraphrase", similarity, line.text);
        }
      }

      // D. Conversational: adds no new angle, because someone just covered it.
      //    Only applies between questions — two people reacting to the same
      //    moment is what a crowd *is*, and must not be suppressed.
      if (candidateIsQuestion && isQuestion(line.text)) {
        const shared = conceptsOf(line.text);
        const overlap = jaccard(candidateConcepts, shared);
        if (overlap >= 0.5 && candidateConcepts.size > 0) {
          note("conversational", overlap, line.text);
        }
      }
    }

    // The behaviour class, against what our accounts have just done. Only the
    // classes where repetition actually grates: asking, requesting and
    // changing the subject are turns in a conversation, and doing one twice in
    // a row is noticeable. Reacting twice is a crowd.
    if (SATURATING_INTENTS.has(intent)) {
      const used = this.recentIntents(6);
      if (used.includes(intent)) {
        note("conversational", 0.9, `an account already did "${intent}"`);
      }
    }

    if (!worst.duplicate && worst.pileOn && this.event) this.event.pileOnUsed = true;
    return worst;
  }

  /**
   * The compact structured state sent to the model in place of raw history.
   * Everything here is derived, so it costs nothing to produce and it stays a
   * fixed small size no matter how long the stream runs.
   */
  digest(): string {
    const lines: string[] = [];
    const saturation = this.saturation();
    const reaction = this.reaction();

    lines.push(`chat energy: ${this.energy()}${reaction.phase !== "idle" ? `; reaction phase: ${reaction.phase}` : ""}`);

    const real = this.realLines();
    if (real.length > 0) {
      lines.push("what real people in chat just said — this is what you are in the room with:");
      for (const line of real) lines.push(`  - ${line}`);
    } else {
      lines.push("no real viewer has said anything recently; the room is your accounts only.");
    }

    const streamer = this.streamerLines();
    if (streamer.length > 0) {
      lines.push("what the streamer has typed recently (the room's source of fact):");
      for (const line of streamer) lines.push(`  - ${line}`);
    }

    const topics = this.topics(4);
    if (topics.length > 0) {
      lines.push("current topics: " + topics.map((topic) => topic.term).join(", "));
    }

    if (saturation.covered.length > 0) {
      lines.push("ground already covered by questions: " + saturation.covered.join(", "));
    }
    if (saturation.saturated) {
      lines.push("this topic is saturated — another factual question about it adds nothing.");
    }

    const open = this.openQuestions();
    if (open.length > 0) {
      lines.push("questions already asked and not yet answered — do not re-ask these:");
      for (const question of open) lines.push(`  - ${question}`);
    }

    const intents = this.recentIntents(6);
    if (intents.length > 0) {
      lines.push("what accounts on your side have already done: " + intents.join(", "));
    }

    const ratio = this.questionRatio();
    if (ratio > 0.4) {
      lines.push(`${Math.round(ratio * 100)}% of recent messages are questions; the room is already asking plenty.`);
    }

    return lines.join("\n");
  }
}
