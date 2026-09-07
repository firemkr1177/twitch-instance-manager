/**
 * Persistent, lightweight behavioural tendencies per account.
 *
 * These are **probability biases, not rules**. A persona with a low question
 * bias still asks questions; it just asks fewer of them. Nothing here should
 * produce a caricature — the traits sit mostly in the middle of their range and
 * only a few per persona land far enough from centre to be noticeable.
 *
 * Identity is keyed to the Twitch login, not the slot. The same account is the
 * same participant whichever slot it happens to be signed into, and moving it
 * does not change who it is. A slot with no login yet falls back to a
 * slot-seeded identity so it still behaves consistently within a session.
 *
 * Two layers, kept apart:
 *
 *   baseline   stable traits and typing habits, derived from the identity seed
 *   session    small offsets drawn once per session and drifting slowly, so a
 *              person is recognisably themselves without being identical every
 *              night — within-person variance is what real viewers have
 */

/** Deterministic PRNG (mulberry32), so the same seed always yields the same person. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a, so a login maps to a stable 32-bit seed. */
function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Pulls a value toward the middle of the range. Real people cluster; drawing
 * traits uniformly would make every persona an extreme of something.
 */
const centred = (random: () => number): number => (random() + random() + random()) / 3;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

export type TraitKey =
  | "talkFrequency"
  | "questionBias"
  | "replyToChat"
  | "topicStart"
  | "verbosity"
  | "slangIntensity"
  | "emoteUsage"
  | "sarcasm"
  | "friendliness"
  | "teasing"
  | "reactionIntensity"
  | "capsBias"
  | "familiarity";

export const TRAIT_KEYS: TraitKey[] = [
  "talkFrequency",
  "questionBias",
  "replyToChat",
  "topicStart",
  "verbosity",
  "slangIntensity",
  "emoteUsage",
  "sarcasm",
  "friendliness",
  "teasing",
  "reactionIntensity",
  "capsBias",
  "familiarity",
];

/**
 * Consistent typing habits. Subtle, and never random corruption: these are the
 * things one person does the same way every time, which is what makes a voice
 * recognisable over many messages.
 */
export interface TypingHabits {
  /** 0 = always drops apostrophes ("dont"), 1 = always types them. */
  apostrophes: number;
  /** Tendency to stretch a vowel when excited. Scales the corpus rate. */
  stretch: number;
  /** Uses u / ur / yall / rn style shortenings. */
  abbreviation: number;
  /** Avoids terminal punctuation even when writing a sentence. */
  punctuationAvoidance: number;
  /** The emoji this person actually reaches for, in preference order. */
  emojiPreference: string[];
  /** Habitual shortenings this person uses, if any. */
  shortenings: string[];
}

export interface Persona {
  /** Stable identity key: the Twitch login, or `slot:N` before one is known. */
  identity: string;
  slot: number;

  // --- Decision traits: these change whether and when the persona speaks -----
  talkFrequency: number;
  questionBias: number;
  replyToChat: number;
  topicStart: number;

  // --- Style traits: these change how the message reads ---------------------
  verbosity: number;
  slangIntensity: number;
  emoteUsage: number;
  sarcasm: number;
  friendliness: number;
  teasing: number;
  reactionIntensity: number;
  capsBias: number;
  familiarity: number;

  habits: TypingHabits;
}

/** Emoji this room actually uses, from DATASET_NOTES.md, most common first. */
const ROOM_EMOJI = ["😂", "🤣", "😭", "😍", "😁", "🥰", "❤"];

const SHORTENING_POOL = ["tbh", "ngl", "rn", "idk", "prob", "lowkey", "kinda", "smth", "atp"];

function drawHabits(random: () => number): TypingHabits {
  const preferred: string[] = [];
  // Most people have one or two go-to emoji, weighted toward the room's top three.
  const first = ROOM_EMOJI[Math.floor(random() * 3)] ?? "😂";
  preferred.push(first);
  if (random() < 0.6) {
    const second = ROOM_EMOJI[Math.floor(random() * ROOM_EMOJI.length)] ?? "😭";
    if (second !== first) preferred.push(second);
  }
  const shortenings: string[] = [];
  const habitCount = random() < 0.5 ? 0 : random() < 0.7 ? 1 : 2;
  while (shortenings.length < habitCount) {
    const pick = SHORTENING_POOL[Math.floor(random() * SHORTENING_POOL.length)] ?? "tbh";
    if (!shortenings.includes(pick)) shortenings.push(pick);
  }
  return {
    apostrophes: centred(random),
    stretch: centred(random),
    abbreviation: centred(random),
    punctuationAvoidance: 0.5 + centred(random) * 0.5,
    emojiPreference: preferred,
    shortenings,
  };
}

/**
 * The persona for an account.
 *
 * @param identity Twitch login, lowercased. Falls back to `slot:N`.
 */
export function personaFor(identity: string | number | null, slot?: number): Persona {
  // A bare number is a slot with no login known (and the older call shape).
  if (typeof identity === "number") {
    slot = identity;
    identity = null;
  }
  slot = slot ?? 0;
  const key = identity && identity.trim() !== "" ? identity.trim().toLowerCase() : `slot:${slot}`;
  // Offset keeps a short key from drawing the PRNG's flattest opening values.
  const random = seeded(hashSeed(key) ^ 0x9e3779b9);
  const persona: Persona = {
    identity: key,
    slot,
    talkFrequency: centred(random),
    questionBias: centred(random),
    replyToChat: centred(random),
    topicStart: centred(random),
    verbosity: centred(random),
    slangIntensity: centred(random),
    emoteUsage: centred(random),
    sarcasm: centred(random),
    friendliness: centred(random),
    teasing: centred(random),
    reactionIntensity: centred(random),
    capsBias: centred(random),
    familiarity: centred(random),
    habits: drawHabits(random),
  };
  return persona;
}

/** Compatibility for callers that only know a slot. */
export function personaForSlot(slot: number): Persona {
  return personaFor(null, slot);
}

// --- session variation ------------------------------------------------------------

/**
 * Per-session offsets around the baseline. Drawn once when a session starts
 * and nudged a little as it runs, so the same person is a bit chattier one
 * night and a bit drier the next, without ever leaving their own range.
 */
export interface SessionMood {
  offsets: Record<TraitKey, number>;
  startedAt: number;
  lastDriftAt: number;
}

const SESSION_SPREAD = 0.12;
const DRIFT_EVERY_MS = 10 * 60_000;
const DRIFT_STEP = 0.04;

export function newSessionMood(now = Date.now()): SessionMood {
  const offsets = {} as Record<TraitKey, number>;
  for (const key of TRAIT_KEYS) offsets[key] = (Math.random() * 2 - 1) * SESSION_SPREAD;
  return { offsets, startedAt: now, lastDriftAt: now };
}

/** Slow random walk, bounded, so a mood is a tendency rather than a switch. */
export function driftMood(mood: SessionMood, now = Date.now()): void {
  if (now - mood.lastDriftAt < DRIFT_EVERY_MS) return;
  mood.lastDriftAt = now;
  for (const key of TRAIT_KEYS) {
    const next = (mood.offsets[key] ?? 0) + (Math.random() * 2 - 1) * DRIFT_STEP;
    mood.offsets[key] = Math.max(-SESSION_SPREAD * 1.5, Math.min(SESSION_SPREAD * 1.5, next));
  }
}

/**
 * The trait value in effect for one opportunity: baseline, plus the session's
 * offset, plus a small per-opportunity wobble. The characteristic emerges over
 * many messages; no single message is forced to display it.
 */
export function effectiveTrait(persona: Persona, mood: SessionMood | null, key: TraitKey, random = Math.random): number {
  const base = persona[key];
  const offset = mood?.offsets[key] ?? 0;
  const wobble = (random() * 2 - 1) * 0.08;
  return clamp01(base + offset + wobble);
}

// --- per-persona runtime memory ------------------------------------------------------

/**
 * A tiny memory per account, so it does not contradict itself or repeat its
 * own moves. Never fed to the model wholesale; only used locally and, at most,
 * as one short line.
 */
export interface PersonaMemory {
  lastMessages: { text: string; at: number }[];
  lastTopic: string | null;
  lastQuestion: { text: string; at: number } | null;
  mentionedBy: { who: string; at: number } | null;
  recentStyles: { casing: string; lengthClass: string; emoji: boolean; at: number }[];
  /** Slang tokens used, with when, so a favourite word does not become a tic. */
  slangUsed: Map<string, number>;
  /** Behaviour classes of the last few messages. */
  recentActs: string[];
}

export function newMemory(): PersonaMemory {
  return {
    lastMessages: [],
    lastTopic: null,
    lastQuestion: null,
    mentionedBy: null,
    recentStyles: [],
    slangUsed: new Map(),
    recentActs: [],
  };
}

export function remember(
  memory: PersonaMemory,
  message: string,
  style: { casing: string; lengthClass: string; emoji: boolean },
  act: string,
  topic: string | null,
  slangTokens: string[],
  now = Date.now(),
): void {
  memory.lastMessages.push({ text: message, at: now });
  if (memory.lastMessages.length > 5) memory.lastMessages.shift();
  memory.recentStyles.push({ ...style, at: now });
  if (memory.recentStyles.length > 6) memory.recentStyles.shift();
  memory.recentActs.push(act);
  if (memory.recentActs.length > 6) memory.recentActs.shift();
  if (topic) memory.lastTopic = topic;
  if (act === "question") memory.lastQuestion = { text: message, at: now };
  for (const token of slangTokens) memory.slangUsed.set(token.toLowerCase(), now);
  if (memory.slangUsed.size > 30) {
    const oldest = [...memory.slangUsed.entries()].sort((a, b) => a[1] - b[1])[0];
    if (oldest) memory.slangUsed.delete(oldest[0]);
  }
}

/** Slang this person used within the window, so it can be kept out of hints. */
export function recentSlang(memory: PersonaMemory, withinMs = 10 * 60_000, now = Date.now()): string[] {
  return [...memory.slangUsed.entries()].filter(([, at]) => now - at < withinMs).map(([token]) => token);
}

// --- description ----------------------------------------------------------------

/** Style traits and the clause each end of the scale contributes. */
const STYLE: { key: TraitKey; low: string; high: string }[] = [
  { key: "verbosity", low: "keeps it to a couple of words", high: "will write a full sentence when they have something to say" },
  { key: "slangIntensity", low: "mostly plain words, little slang", high: "leans on slang" },
  { key: "emoteUsage", low: "rarely uses emoji", high: "often ends with an emoji" },
  { key: "sarcasm", low: "says things straight", high: "dry and sarcastic" },
  { key: "friendliness", low: "detached, not especially warm", high: "warm and supportive" },
  { key: "teasing", low: "does not tease the streamer", high: "teases the streamer" },
  { key: "reactionIntensity", low: "understated even at big moments", high: "reacts loudly" },
  { key: "familiarity", low: "newer here, watches more than talks", high: "a regular who talks to the streamer like a friend" },
];

/**
 * A short description of what makes this persona distinctive.
 *
 * Only the traits furthest from the middle are described. Casing is not among
 * them: it is decided per message by the surface plan, from the corpus and the
 * persona's `capsBias`, rather than described as a fixed characteristic.
 */
export function describePersona(persona: Persona, mood: SessionMood | null = null, count = 3): string {
  const scored = STYLE.map((trait) => {
    const value = clamp01(persona[trait.key] + (mood?.offsets[trait.key] ?? 0));
    return { distance: Math.abs(value - 0.5), text: value < 0.5 ? trait.low : trait.high };
  });
  scored.sort((a, b) => b.distance - a.distance);
  return scored
    .slice(0, count)
    .map((trait) => trait.text)
    .join("; ");
}

/**
 * One short line about how this person types. Only habits that are actually
 * pronounced are mentioned; an average habit is not a habit.
 */
export function describeHabits(persona: Persona): string | null {
  const parts: string[] = [];
  const h = persona.habits;
  if (h.apostrophes < 0.3) parts.push("skips apostrophes (dont, cant)");
  if (h.abbreviation > 0.7) parts.push("shortens to u / ur / rn");
  if (h.shortenings.length > 0 && persona.slangIntensity > 0.4) parts.push(`sometimes says ${h.shortenings.join(", ")}`);
  if (h.punctuationAvoidance > 0.85) parts.push("never ends with a full stop");
  return parts.length > 0 ? parts.join("; ") : null;
}

// --- legacy length sampling -----------------------------------------------------------

/**
 * Kept for the offline harness and as the fallback when no profile is loaded.
 * The live path samples from the corpus profile in `plan.ts`.
 */
export function sampleLength(persona: Persona, random: () => number, crowded: boolean): number {
  const roll = random();
  const stretch = persona.verbosity * (crowded ? 0.35 : 1);
  if (roll < 0.42 - stretch * 0.15) return 1;
  if (roll < 0.66 - stretch * 0.1) return 2 + Math.floor(random() * 2);
  if (roll < 0.88) return 4 + Math.floor(random() * 3);
  if (crowded) return 4 + Math.floor(random() * 3);
  return 8 + Math.floor(random() * (5 + stretch * 8));
}

/** Plain-language target for the prompt, so the model is not handed a number. */
export function lengthBrief(target: number): string {
  if (target <= 1) return "one word, or a single emote";
  if (target <= 3) return `about ${target} words — a fragment, not a sentence`;
  if (target <= 6) return `roughly ${target} words, still a fragment`;
  return `up to about ${target} words; this is one of the rare longer ones, but keep it to a single thought`;
}
