import type { ActiveProfile } from "./profiles";
import type { Energy, Phase, Room } from "./room";
import { isQuestion, primaryConcept } from "./room";
import type { StreamState } from "./stream";
import { effectiveTrait, recentSlang, type Persona, type PersonaMemory, type SessionMood } from "./personas";

/**
 * The local message plan.
 *
 * Decided before the model is called, from the room, the stream, the corpus
 * profile and the persona. It fixes *what kind of chat act fits* — who is
 * speaking, at whom, how long, how loud, whether a question is on the table,
 * which reaction stage the room is in — and leaves the exact wording to the
 * model. Nothing here is a template; nothing here contains words the message
 * must use.
 *
 * Every distribution is sampled, not enforced per message. The profile's
 * measured numbers are the base; conditioning on energy, reaction phase and
 * persona is policy, and it is written here so it can be read and tested in
 * one place.
 */

export type Relation = "close" | "moderate" | "loose";
export type Target = "streamer" | "viewer" | "room" | "none";
export type LengthClass = "one" | "short" | "medium" | "long";
export type Casing = "natural" | "lower" | "caps" | "mixed";
export type Act = "reflex" | "echo" | "reaction" | "observation" | "reply" | "question" | "plain";

export interface MessagePlan {
  speaker: string;
  slot: number;
  act: Act;
  target: Target;
  targetName: string | null;
  relation: Relation;
  lengthClass: LengthClass;
  targetWords: number;
  questionAllowed: boolean;
  phase: Phase;
  energy: Energy;
  casing: Casing;
  stretch: boolean;
  punctuation: "none" | "natural";
  emoji: "none" | "optional" | "cluster";
  /** Emote codes observed in this channel that the message may use. */
  emotes: string[];
  /** When set, the whole message should be this emote (an emote-only line). */
  emoteOnly: string | null;
  /** The real viewer token to echo, for a convergence message. */
  echoOf: string | null;
  /** Situation tags for contextual lexicon retrieval. */
  situation: string[];
  /** Versions the plan was built against, for the staleness gate. */
  roomVersion: number;
  decisiveVersion: number;
  groundingVersion: number;
  roomCursor: number;
  profileId: string;
}

export interface PlanInput {
  persona: Persona;
  mood: SessionMood | null;
  memory: PersonaMemory;
  speaker: string;
  room: Room;
  stream: StreamState;
  profile: ActiveProfile;
  relation: Relation;
  /** Our realised emoji rate over the recent window, 0–1, or null when unknown. */
  realisedEmojiRate: number | null;
  random?: () => number;
}

// --- opportunity -------------------------------------------------------------------

export interface Opportunity {
  score: number;
  reasons: string[];
  /** True when a spike justifies a turn before the interval has elapsed. */
  burst: boolean;
}

/**
 * Whether there is anything to say, scored from a handful of signals.
 *
 * Deliberately few, deliberately additive, and each one testable on its own.
 * A due interval is the *opportunity to consider* a message, not a reason to
 * manufacture one: a quiet room with nothing new since our last message scores
 * near zero however long it has been.
 */
export function scoreOpportunity(input: {
  room: Room;
  stream: StreamState;
  lastSentAt: number | null;
  intervalMs: number;
  now?: number;
}): Opportunity {
  const now = input.now ?? Date.now();
  const { room, stream } = input;
  const reasons: string[] = [];

  const latest = room.latestRealLine();
  const sinceReal = room.sinceRealMs(now);
  const reaction = room.reaction(now);
  const energy = room.energy();
  const sinceOurs = input.lastSentAt === null ? null : now - input.lastSentAt;

  // A due turn in a room with real people in it is the baseline opportunity:
  // the chance to consider a message, worth exactly the threshold on its own.
  // Everything below moves it up or down from there.
  let score = OPPORTUNITY_BASE;
  reasons.push(sinceOurs === null ? "first message" : "due");

  // A deliberate reason to stay silent, as opposed to a discouragement.
  // Discouragements below thin traffic out; only a hold may take a due turn
  // under the threshold. Without that distinction a fleet that is most of a
  // small channel scores 0.30 − 0.10 (share) = 0.20 on every turn and stops
  // speaking for good: 450 consecutive holds in a recorded session, none of
  // them a decision anybody meant to make.
  let hold = false;

  // Something the streamer said or did is the strongest reason there is.
  if (stream.streamerActiveWithin(30_000, now) || (room.sinceStreamerMs(now) ?? Infinity) < 30_000) {
    score += 0.35;
    reasons.push("streamer just spoke");
  }

  // A real viewer adding something new.
  if (latest && !latest.streamer && sinceReal !== null && sinceReal < 45_000) {
    const novelty = room.noveltyOf(latest.text);
    score += 0.1 + 0.25 * novelty;
    reasons.push(`new viewer line (novelty ${novelty.toFixed(2)})`);
  }

  // Reaction phase: a spike is the moment; decay is the moment passing.
  if (reaction.phase === "spike") {
    score += 0.2 + 0.2 * reaction.salience;
    reasons.push(`spike (salience ${reaction.salience.toFixed(2)})`);
  } else if (reaction.phase === "elaboration") {
    score += 0.15;
    reasons.push("elaboration");
  } else if (reaction.phase === "decay") {
    score -= 0.15;
    reasons.push("decay");
  }

  // Has the room already reacted enough to this event? Counted generously
  // enough that a fleet does not silence itself after one reply: six messages
  // where only one is ours is a room that reacted, but six where one is ours
  // and five are other people's is a room still reacting.
  if (reaction.phase !== "idle" && reaction.reactions >= 8 && reaction.ourReactions >= 3) {
    score -= 0.25;
    hold = true;
    reasons.push("room already reacted");
  }

  // Our share of the traffic. Mild: on a small channel our accounts are
  // supposed to be most of it — that is what the tool is for — so this only
  // thins things out once we are almost the entire room. It is a hold rather
  // than a discouragement: being nearly the whole room is a reason to wait for
  // a real line, and the long-silence branch below lifts it when the wait has
  // gone on long enough to be conspicuous in itself.
  const share = room.ourShare();
  if (share > 0.85) {
    score -= 0.1 * ((share - 0.85) / 0.15);
    hold = true;
    reasons.push(`our share ${Math.round(share * 100)}%`);
  }

  // Spoke a moment ago. Only a burst can overcome this.
  if (sinceOurs !== null && sinceOurs < input.intervalMs / 2) {
    score -= 0.2;
    reasons.push("spoke recently");
  }

  // A dead room does not get conversation invented for it. Nothing new since
  // our last message and nobody talking: hold, until enough time has passed
  // that a person in a small room would say something anyway (SEMANTIC_CHAT
  // §1.8: in a small chat a long silence is conspicuous).
  //
  // Patience scales with the configured interval instead of sitting at a flat
  // 45s: on a room set to talk every 1–2s a fixed three-quarter-minute hold is
  // the setting being overruled, not realism. Four intervals keeps a dead room
  // materially slower than a live one at every setting, and the 45s cap keeps
  // the original behaviour for wide intervals.
  const nothingNew = sinceOurs !== null && sinceReal !== null && sinceReal >= sinceOurs;
  if (energy === "quiet" && nothingNew) {
    const patience = Math.min(45_000, 4 * input.intervalMs);
    if ((sinceOurs ?? 0) < patience) {
      score = Math.min(score, 0.05);
      hold = true;
      reasons.push("quiet; nothing new since our last message");
    } else {
      // Long enough that holding is now the conspicuous thing, so every hold
      // is released: a room that is only us because nobody else is here is not
      // a room we are drowning out.
      score = Math.min(score, OPPORTUNITY_BASE);
      hold = false;
      reasons.push("quiet; long silence");
    }
  }

  // Nothing is holding, so a due turn is still worth what a due turn is worth.
  if (!hold) score = Math.max(score, OPPORTUNITY_BASE);

  const burst = reaction.phase === "spike" && score >= 0.6 && reaction.ourReactions === 0;
  return { score: Math.max(0, Math.min(1, score)), reasons, burst };
}

/** What a due turn is worth by itself. */
export const OPPORTUNITY_BASE = 0.3;
/** The score a due turn needs before generation is considered. */
export const OPPORTUNITY_THRESHOLD = 0.25;

// --- sampling helpers -------------------------------------------------------------------

function pick<T extends string>(weights: Record<T, number>, random: () => number): T {
  const entries = Object.entries(weights) as [T, number][];
  const total = entries.reduce((sum, [, w]) => sum + Math.max(0, w), 0);
  let roll = random() * total;
  for (const [key, weight] of entries) {
    roll -= Math.max(0, weight);
    if (roll <= 0) return key;
  }
  return entries[entries.length - 1]![0];
}

/** Word-count buckets from the profile histogram, as probabilities. */
function lengthWeights(profile: ActiveProfile): Record<string, number> {
  const histogram = profile.metrics.length.histogram;
  const total = Object.values(histogram).reduce((a, b) => a + b, 0) || 1;
  const out: Record<string, number> = {};
  for (const [bucket, count] of Object.entries(histogram)) out[bucket] = count / total;
  return out;
}

function classOf(words: number): LengthClass {
  if (words <= 1) return "one";
  if (words <= 3) return "short";
  if (words <= 7) return "medium";
  return "long";
}

// --- the plan -------------------------------------------------------------------------------

export function buildPlan(input: PlanInput): MessagePlan {
  const random = input.random ?? Math.random;
  const { persona, mood, memory, room, stream, profile } = input;
  const now = Date.now();
  const energy = room.energy();
  const reaction = room.reaction(now);
  const phase = reaction.phase;
  const latest = room.latestRealLine();
  const crowded = energy === "busy" || energy === "chaotic";

  const trait = (key: Parameters<typeof effectiveTrait>[2]) => effectiveTrait(persona, mood, key, random);
  const verbosity = trait("verbosity");
  const capsBias = trait("capsBias");
  const emoteUsage = trait("emoteUsage");
  const reactionIntensity = trait("reactionIntensity");
  const replyToChat = trait("replyToChat");
  const questionBias = trait("questionBias");

  // --- target ---------------------------------------------------------------------
  // A natural mixture of streamer-, viewer-, room-directed and untargeted
  // lines. Social state moves it: being mentioned makes a reply likely; three
  // streamer-directed messages in a row from our side make a fourth unlikely.
  const mentioned = room.mentionedRecently(input.speaker, 3 * 60_000, now);
  const recentTargets = room.recentTargets(3);
  const streamerStreak = recentTargets.length >= 3 && recentTargets.every((t) => t === "streamer");
  const viewerAvailable = latest !== null && !latest.streamer && latest.ageMs < 2 * 60_000;
  const targetWeights: Record<Target, number> = {
    none: 0.45,
    room: 0.2,
    streamer: 0.2 * (streamerStreak ? 0.3 : 1) * (stream.streamerActiveWithin(60_000, now) ? 1.5 : 1),
    viewer: viewerAvailable ? 0.15 * (0.5 + replyToChat) * (mentioned ? 4 : 1) : 0,
  };
  if (phase === "spike") {
    targetWeights.none *= 2;
    targetWeights.viewer *= 0.4;
    targetWeights.streamer *= 0.5;
  }
  const target = pick(targetWeights, random);
  const targetName = target === "viewer" ? (mentioned?.from ?? latest?.author ?? null) : null;

  // --- question gate ------------------------------------------------------------------
  // Local and cheap. A question is off the table during a spike, when the
  // ledger already holds the answer to what the room is on about, when the
  // topic is saturated, when the room is already asking plenty, and when this
  // persona asked something a few minutes ago.
  const saturation = room.saturation();
  const askedRecently = memory.lastQuestion !== null && now - memory.lastQuestion.at < 4 * 60_000;
  const latestPrimary = latest !== null && !latest.streamer && isQuestion(latest.text) ? primaryConcept(latest.text) : null;
  const subjectAnswered = latestPrimary !== null && stream.answers([latestPrimary], now) !== null;
  // The base rate is set from the corpus (question-shaped messages are under
  // five percent), then moved by the persona and the room: a quiet
  // conversational room asks more, a busy one less.
  const questionAllowed =
    phase !== "spike" &&
    !saturation.saturated &&
    !askedRecently &&
    !subjectAnswered &&
    room.questionRatio() < 0.25 &&
    random() < questionBias * (energy === "quiet" ? 0.35 : 0.2);

  // --- act -------------------------------------------------------------------------------
  // The behaviour class. It shapes the length and style below and is the
  // pre-generation half of the intent metadata; the post-generation half is
  // derived from the text (`deriveIntent`), never asked of the model.
  let echoOf: string | null = null;
  let act: Act;
  const echoable =
    phase === "spike" &&
    !reaction.pileOnUsed &&
    latest !== null &&
    !latest.streamer &&
    latest.text.trim().split(/\s+/).length <= 2 &&
    !isQuestion(latest.text);
  if (phase === "spike") {
    if (echoable && random() < 0.35) {
      act = "echo";
      echoOf = latest!.text.trim();
    } else {
      act = "reflex";
    }
  } else if (questionAllowed && random() < 0.6) {
    act = "question";
  } else if (target === "viewer") {
    act = "reply";
  } else if (phase === "elaboration" && random() < 0.6) {
    act = "observation";
  } else if (random() < 0.35 + (energy === "quiet" ? 0.2 : 0)) {
    act = "plain";
  } else {
    act = "reaction";
  }

  // --- length --------------------------------------------------------------------------------
  const weights = lengthWeights(profile);
  const scale = (buckets: string[], factor: number) => {
    for (const b of buckets) if (weights[b] !== undefined) weights[b] = (weights[b] ?? 0) * factor;
  };
  const MID = ["4", "5", "6", "7"];
  const LONG = ["8+"];
  if (act === "reflex" || act === "echo") {
    // VARIATION §10: joining the spike means one word, no cleverness.
    for (const b of Object.keys(weights)) weights[b] = 0;
    weights["1"] = 0.75;
    weights["2"] = 0.2;
    weights["3"] = 0.05;
  } else {
    if (phase === "elaboration") {
      scale(["1"], 0.7);
      scale(["2", "3"], 1.1);
      scale(MID, 1.5);
    }
    if (energy === "quiet") {
      // SEMANTIC_CHAT §1.8/§2.8: a small room talks more and longer. The
      // direction is documented; the magnitude is policy and uncalibrated.
      scale(["1"], 0.6);
      scale(MID, 1.5);
      scale(LONG, 2);
    }
    if (crowded) {
      // VARIATION §1: at speed nothing over about four words is read.
      scale(MID, 0.6);
      scale(LONG, 0.2);
    }
    scale(MID, 0.6 + verbosity * 0.8);
    scale(LONG, 0.4 + verbosity * 1.2);
    if (act === "question" || act === "reply") {
      scale(["1"], 0.15);
    }
    if (act === "observation") {
      scale(["1"], 0.3);
    }
  }
  const bucket = pick(weights, random);
  let targetWords: number;
  if (bucket === "8+") targetWords = 8 + Math.floor(random() * (4 + verbosity * 8));
  else targetWords = Number(bucket);
  const lengthClass = classOf(targetWords);

  // --- casing ---------------------------------------------------------------------------------
  // Profile base, then: volume follows the moment (VARIATION §2), the persona's
  // own bias, and the act. Questions and plain remarks lean lowercase; a spike
  // reflex leans caps. Nothing forces a percentage on any single message.
  const casingRef = profile.metrics.casing;
  const casing: Record<Casing, number> = {
    caps: casingRef.caps,
    lower: casingRef.lower,
    natural: casingRef.mixed,
    mixed: 0,
  };
  casing.caps *= 0.5 + capsBias;
  casing.lower *= 1.5 - capsBias;
  if (phase === "spike") {
    casing.caps *= 1 + reaction.salience;
    casing.lower *= 0.7;
  }
  if (act === "question" || act === "plain" || act === "reply" || energy === "quiet") {
    casing.caps *= 0.5;
    casing.lower *= 1.3;
  }
  if (lengthClass === "long") casing.caps *= 0.3;
  if (lengthClass === "one") casing.caps *= 1.2;
  let chosenCasing = pick(casing, random);
  // Accidental caps ("Wwwwwww") is excitement leaking into motor control:
  // rare, and only on a message that is already hot.
  if (chosenCasing === "caps" && phase === "spike" && reactionIntensity > 0.6 && random() < 0.1) chosenCasing = "mixed";

  // --- stretching -------------------------------------------------------------------------------
  let stretchP = profile.metrics.stretch / 100;
  stretchP *= 0.5 + persona.habits.stretch;
  if (phase === "spike") stretchP *= 1.6;
  if (energy === "quiet") stretchP *= 0.6;
  if (act === "question" || act === "plain") stretchP *= 0.3;
  if (lengthClass === "long") stretchP *= 0.5;
  const stretch = random() < Math.min(0.7, stretchP);

  // --- punctuation ------------------------------------------------------------------------------
  // Chat is essentially unpunctuated (VARIATION §4). A question may carry its
  // mark about as often as the corpus shows; anything else almost never.
  let punctuation: "none" | "natural" = "none";
  if (act === "question") {
    const questionMarkShare = profile.metrics.question > 0 ? Math.min(1, 2.1 / profile.metrics.question) : 0.4;
    if (random() < questionMarkShare) punctuation = "natural";
  } else {
    const p = (profile.metrics.punctuation.any / 100) * (1.5 - persona.habits.punctuationAvoidance);
    if (random() < p) punctuation = "natural";
  }

  // --- emoji ----------------------------------------------------------------------------------------
  // Distribution-aware rather than "not in the last four": the persona's own
  // usage, the moment, and our realised session rate all move the odds. A
  // cluster is allowed when the room is actually spiking.
  let emojiP = profile.metrics.emoji / 100;
  emojiP *= 0.4 + emoteUsage * 1.2;
  if (phase === "spike" || phase === "elaboration") emojiP *= 1.4;
  if (act === "question" || act === "plain") emojiP *= 0.3;
  const recentEmoji = memory.recentStyles.slice(-2).filter((s) => s.emoji).length;
  if (recentEmoji >= 2) emojiP *= 0.25;
  else if (recentEmoji === 1) emojiP *= 0.6;
  const reference = profile.metrics.emoji / 100;
  if (input.realisedEmojiRate !== null && input.realisedEmojiRate > reference * 1.5) emojiP *= 0.5;
  let emoji: "none" | "optional" | "cluster" = "none";
  if (random() < Math.min(0.6, emojiP)) {
    emoji = phase === "spike" && reaction.salience > 0.5 && random() < 0.3 ? "cluster" : "optional";
  }

  // --- emotes -----------------------------------------------------------------------------------------
  // Only codes that have rendered in this channel. Never a code from a corpus.
  const observed = room.observedEmotes().slice(0, 6);
  const emotes = observed.map((e) => e.code);
  let emoteOnly: string | null = null;
  if (emotes.length > 0 && (act === "reflex" || act === "reaction")) {
    let p = (profile.metrics.emoteOnly / 100) * (0.5 + emoteUsage);
    if (phase === "spike") p *= 2;
    const recentlySeen = observed.filter((e) => now - e.lastSeenAt < 5 * 60_000);
    if (recentlySeen.length === 0) p *= 0.3;
    if (random() < Math.min(0.35, p)) {
      const pool = recentlySeen.length > 0 ? recentlySeen : observed;
      emoteOnly = pool[Math.floor(random() * pool.length)]?.code ?? null;
    }
  }

  // --- situation tags for lexicon retrieval ------------------------------------------------------------
  const situation: string[] = [act];
  if (phase !== "idle") situation.push(phase);
  situation.push(energy);
  if (target !== "none") situation.push(`to:${target}`);
  if (latest) {
    const t = latest.text.toLowerCase();
    if (/\b(lol|lmao|haha|😂|🤣|😭)/.test(t)) situation.push("laughter");
    if (/\b(nah+|no way|what|wtf|bro+)\b/.test(t)) situation.push("disbelief");
    if (/\b(back|live|yo+|hello|hi)\b/.test(t)) situation.push("greeting");
    if (/\b(w|ww+|lets go+|let's go+|dub)\b/.test(t)) situation.push("hype");
    if (/\b(rip|died|dead|lost|fell|failed|missed)\b/.test(t)) situation.push("failure");
    if (/\b(won|clutch|insane|crazy|got it|finally)\b/.test(t)) situation.push("success");
    if (latest.streamer) situation.push("streamer-said");
  }
  for (const used of recentSlang(memory, 10 * 60_000, now)) situation.push(`avoid:${used}`);

  return {
    speaker: input.speaker,
    slot: persona.slot,
    act,
    target,
    targetName,
    relation: phase === "spike" ? "close" : input.relation,
    lengthClass,
    targetWords,
    questionAllowed: questionAllowed && act === "question",
    phase,
    energy,
    casing: chosenCasing,
    stretch,
    punctuation,
    emoji,
    emotes,
    emoteOnly,
    echoOf,
    situation,
    roomVersion: room.version,
    decisiveVersion: room.decisiveVersion,
    groundingVersion: stream.groundingVersion,
    roomCursor: room.cursor,
    profileId: profile.id,
  };
}

// --- the brief --------------------------------------------------------------------------------------------

const RELATION_BRIEF: Record<Relation, string> = {
  close: "react to what was just said; stay on the same beat",
  moderate: "do not pile onto the exact thing running; a smaller detail, or a different angle",
  loose: "move off the current topic: the game, the streamer, the setup, the music, another viewer",
};

const ACT_BRIEF: Record<Act, string> = {
  reflex: "a reflex. No thought between the moment and typing. Nothing clever",
  echo: "join the pile-on: the same idea as the line you are echoing, shorter or identical, nothing added",
  reaction: "a reaction, not a comment",
  observation: "a small specific observation about what is happening. Noticing beats being clever",
  reply: "a line to another viewer: back them up, tease them, continue their joke, or answer them. No @",
  question: "one short genuine question about one thing nobody has asked",
  plain: "an ordinary plain remark. No slang needed. Low energy is fine",
};

/** The plan as a few short instruction lines. No numbers the model could hit literally. */
export function planBrief(plan: MessagePlan): string[] {
  const lines: string[] = [];
  lines.push(`- This is ${ACT_BRIEF[plan.act]}.`);
  if (plan.echoOf) lines.push(`- Echo of: "${plan.echoOf}"`);
  if (plan.emoteOnly) {
    lines.push(`- Send only the emote ${plan.emoteOnly}, on its own, possibly repeated two or three times.`);
  } else {
    lines.push(`- Length: ${lengthLine(plan)}.`);
  }
  if (plan.act !== "reflex" && plan.act !== "echo") lines.push(`- Relation: ${RELATION_BRIEF[plan.relation]}.`);
  switch (plan.target) {
    case "streamer":
      lines.push("- Aimed at the streamer, who will probably never read it.");
      break;
    case "viewer":
      lines.push(`- Aimed at ${plan.targetName ?? "another viewer"}. Do not use @.`);
      break;
    case "room":
      lines.push("- Said to the room in general.");
      break;
    default:
      lines.push("- Not addressed to anyone; just typed.");
  }
  lines.push(
    plan.questionAllowed
      ? "- A question is acceptable if you genuinely want to know and nobody has asked it."
      : "- Not a question.",
  );
  const style: string[] = [];
  switch (plan.casing) {
    case "caps":
      style.push("all caps");
      break;
    case "lower":
      style.push("all lowercase");
      break;
    case "mixed":
      style.push("caps with a slip, like the shift key was let go mid-word");
      break;
    default:
      style.push("whatever casing comes naturally");
  }
  style.push(plan.stretch ? "one stretched vowel is fine" : "no stretched letters");
  style.push(plan.punctuation === "none" ? "no punctuation" : "punctuation only if it means something");
  if (plan.emoji === "cluster") style.push("a small cluster of the same emoji is fine");
  else if (plan.emoji === "optional") style.push("one emoji at the end is fine");
  else style.push("no emoji");
  lines.push(`- Typing: ${style.join("; ")}.`);
  if (plan.emotes.length > 0 && !plan.emoteOnly) {
    lines.push(`- Emote codes that exist in this channel, if one fits (none is fine): ${plan.emotes.slice(0, 4).join(", ")}. Never any other emote code.`);
  } else if (!plan.emoteOnly) {
    lines.push("- No emote codes at all; none are known for this channel yet.");
  }
  return lines;
}

function lengthLine(plan: MessagePlan): string {
  switch (plan.lengthClass) {
    case "one":
      return "one word";
    case "short":
      return `about ${plan.targetWords} words, a fragment`;
    case "medium":
      return `roughly ${plan.targetWords} words, still a fragment rather than a sentence`;
    default:
      return `up to about ${plan.targetWords} words, one thought`;
  }
}

// --- post-generation classification ---------------------------------------------------------------------

const IMPERATIVE = /^(play|show|go|turn|put|do|stop|try|use|get|open|check|mute|unmute|drink|eat|sleep|say|read|look|watch|bring|call|sub|gift)\b/i;

/**
 * The behaviour class of a message, derived from its text and the plan it
 * came from. Deterministic and local: the model is never asked to label
 * itself, because a model asked to label its message writes messages worth
 * labelling. The label exists for repetition control and diagnostics only.
 */
export function deriveIntent(message: string, plan: MessagePlan | null): string {
  const text = message.trim();
  if (!text) return "other";
  const words = text.split(/\s+/);
  const letters = text.replace(/[^\p{L}\p{N}]/gu, "");
  const emojiOnly = letters.length === 0 && /\p{Extended_Pictographic}/u.test(text);
  if (emojiOnly) return "emote_reaction";
  if (plan?.emoteOnly && words.every((w) => w === plan.emoteOnly)) return "emote_reaction";
  if (plan && plan.emotes.length > 0 && words.every((w) => plan.emotes.includes(w))) return "emote_reaction";
  if (plan?.act === "echo") return "pile_on";
  if (isQuestion(text)) {
    if (plan?.target === "viewer" || /^@/.test(text) || /\b(chat|anyone|yall|y'all)\b/i.test(text)) return "ask_chat";
    return "ask_streamer";
  }
  if (/^@/.test(text) || plan?.target === "viewer") return "reply_to_viewer";
  if (IMPERATIVE.test(text) && words.length <= 6) return "request";
  if (words.length <= 2) return "react";
  if (plan?.act === "observation" || plan?.act === "plain") return "observation";
  if (/\b(remember|earlier|last time|again)\b/i.test(text)) return "callback";
  return "other";
}

/**
 * Whether the text egregiously exceeds the plan. A one-word plan that comes
 * back as a sentence is the over-composition this whole pass exists to stop,
 * and it is caught locally rather than with a repair call.
 */
export function overLength(message: string, plan: MessagePlan): boolean {
  const words = message.trim().split(/\s+/).length;
  if (plan.emoteOnly) return false;
  if (plan.lengthClass === "one") return words >= 6;
  if (plan.lengthClass === "short") return words >= 9;
  if (plan.lengthClass === "medium") return words >= 16;
  return words >= 40;
}
