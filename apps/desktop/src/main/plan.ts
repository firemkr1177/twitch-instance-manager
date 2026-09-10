import type { ActiveProfile } from "./profiles";
import type { Energy, Phase, Room, RoomMessage } from "./room";
import { isQuestion, primaryConcept } from "./room";
import type { StreamState } from "./stream";
import { effectiveTrait, recentSlang, type Persona, type PersonaMemory, type SessionMood } from "./personas";

/**
 * The local batch planner.
 *
 * Decided before the model is called, from the room, the stream, the corpus
 * profile and the personas. A batch is several plans for several accounts,
 * coordinated through the shared room so that they respond to different
 * things: one reacts to the streamer, one answers a viewer, one notices a
 * detail, one says something plain. It fixes *what kind of chat act fits* and
 * its shape, and leaves the wording to the model. Nothing here is a template.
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

/**
 * How long a candidate written for this plan stays true to the room.
 *
 *   moment   a reflex to a beat that is over in seconds
 *   beat     a reaction or reply to a specific line
 *   topic    an observation or question about what is going on
 *   ambient  a plain remark that fits any quiet minute
 */
export type Freshness = "moment" | "beat" | "topic" | "ambient";

export const FRESHNESS_TTL_MS: Record<Freshness, number> = {
  moment: 8_000,
  beat: 25_000,
  topic: 60_000,
  ambient: 90_000,
};

export interface MessagePlan {
  planId: string;
  login: string;
  slot: number;
  act: Act;
  target: Target;
  targetName: string | null;
  /** The real line this plan responds to, when it responds to one. */
  anchorId: string | null;
  anchorText: string | null;
  anchorSpeaker: "streamer" | "viewer" | null;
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
  /** A topic the room has worked over; this line must not restate it. */
  avoidTopic: string | null;
  /** The room has already reacted to the current beat; do not react to it again. */
  avoidBeat: boolean;
  /** The act this plan would have been without the room's saturation. */
  reroutedFrom: Act | null;
  freshness: Freshness;
  createdAt: number;
  expiresAt: number;
  /** Versions the plan was built against, for the freshness gates. */
  roomVersion: number;
  decisiveVersion: number;
  groundingVersion: number;
  roomCursor: number;
  profileId: string;
}

export interface PlanPersona {
  persona: Persona;
  mood: SessionMood | null;
  memory: PersonaMemory;
  login: string;
  slot: number;
}

export interface BatchInput {
  personas: PlanPersona[];
  room: Room;
  stream: StreamState;
  profile: ActiveProfile;
  /** How many plans to produce. Capped by what the room and roster support. */
  count: number;
  /** Our realised emoji rate over the recent window, 0–1, or null when unknown. */
  realisedEmojiRate: number | null;
  /** The room send interval, so no plan is made whose freshness the cadence cannot honour. */
  intervalMs?: number;
  /**
   * What the room's saturation rules out. Strict cadence's alternative to
   * going quiet: the batch is re-aimed, not cancelled.
   */
  avoid?: Avoidance;
  random?: () => number;
  now?: number;
}

// --- room assessment ------------------------------------------------------------------

/**
 * What the room is doing, semantically.
 *
 * Nothing in here is a send blocker by itself. Adaptive cadence turns these
 * conditions into silence; strict cadence turns them into a different
 * conversational plan. That split is the whole point of the pass: "the room
 * already reacted" is a fact about the *current beat*, not a statement that
 * our side has nothing to say.
 */
export interface RoomSemantics {
  /** The beat everyone is reacting to has had enough reactions, ours among them. */
  beatSaturated: boolean;
  /** The leading topic has been worked over; another line about it repeats. */
  topicSaturated: boolean;
  /** Our own accounts are most of the recent chat. */
  weDominate: boolean;
  /** Nobody real is in chat at all. */
  roomDead: boolean;
  /** Nothing has arrived since our last message. */
  nothingNew: boolean;
  /** What the room is on, when it is on something. */
  leadingTopic: string | null;
  /** Our share of the recent window, 0-1. */
  ourShare: number;
}

/**
 * What the planner must steer around in this batch.
 *
 * Strict cadence's answer to a saturated room: do not add to the covered beat
 * or the covered topic, take another thread instead. It changes *what* is
 * generated; it never stops the send clock.
 */
export interface Avoidance {
  /** Do not write another reaction to the beat the room has already covered. */
  currentBeat: boolean;
  /** Do not restate this topic. */
  topic: string | null;
  /** Prefer acts that move on: replies to other viewers, side topics, plain remarks. */
  preferMove: boolean;
}

export const NO_AVOIDANCE: Avoidance = { currentBeat: false, topic: null, preferMove: false };

export interface RoomAssessment {
  /** Whether the room warrants activity of its own accord. Adaptive cadence reads this. */
  active: boolean;
  reasons: string[];
  semantics: RoomSemantics;
  /** Adaptive cadence's deliberate reason to stay quiet, or null. */
  hold: string | null;
  /** Strict cadence's instruction to the planner, in place of that hold. */
  avoid: Avoidance;
}

/** One short phrase for the panel: what strict cadence is doing about `avoid`. */
export function describeAvoidance(avoid: Avoidance): string | null {
  if (avoid.currentBeat && avoid.topic) return `choosing another thread, off "${avoid.topic}"`;
  if (avoid.currentBeat) return "choosing another thread";
  if (avoid.topic) return `moving off "${avoid.topic}"`;
  if (avoid.preferMove) return "moving the conversation on";
  return null;
}

/**
 * How the room reads right now.
 *
 * Deliberately few signals. A real person typed recently, the streamer is
 * active, or a reaction is running: active. Nothing new and nobody talking:
 * hold, until a silence long enough to be conspicuous in a small room.
 *
 * `hold` is only ever consulted by adaptive cadence. Strict cadence reads
 * `avoid` from the same computation and hands it to the planner.
 */
export function assessRoom(input: {
  room: Room;
  stream: StreamState;
  lastSentAt: number | null;
  intervalMs: number;
  now?: number;
}): RoomAssessment {
  const now = input.now ?? Date.now();
  const { room, stream } = input;
  const reasons: string[] = [];
  const sinceReal = room.sinceRealMs(now);
  const sinceOurs = input.lastSentAt === null ? null : now - input.lastSentAt;
  const reaction = room.reaction(now);
  const saturation = room.saturation();
  const share = room.ourShare();
  // How long a dead room is left alone before one message breaks the silence.
  // Never shorter than 45 s whatever the interval: at a 1-2 s setting a dead
  // room that got a line every eight seconds was the setting overruling the
  // room, not a person breaking a silence.
  const patience = Math.max(45_000, 8 * input.intervalMs);

  let active = false;
  if (stream.streamerActiveWithin(60_000, now) || (room.sinceStreamerMs(now) ?? Infinity) < 60_000) {
    active = true;
    reasons.push("streamer active");
  }
  if (sinceReal !== null && sinceReal < Math.max(45_000, 4 * input.intervalMs)) {
    active = true;
    reasons.push("real people talking");
  }
  if (reaction.phase === "spike" || reaction.phase === "elaboration") {
    active = true;
    reasons.push(`reaction ${reaction.phase}`);
  }

  const beatSaturated = reaction.phase !== "idle" && reaction.reactions >= 8 && reaction.ourReactions >= 3;
  const weDominate = share > 0.85 && (sinceReal === null || sinceReal < patience);
  let nothingNew = false;
  let roomDead = false;

  let hold: string | null = null;
  if (beatSaturated) hold = "room already reacted";
  if (weDominate) hold = `our accounts are ${Math.round(share * 100)}% of recent chat`;
  if (!active) {
    if (sinceOurs !== null && sinceOurs < patience) {
      nothingNew = true;
      hold = "quiet; nothing new since our last message";
    } else if (room.activeChatters(5 * 60_000) > 0) {
      // A long silence in a small room is itself conspicuous; break it.
      active = true;
      hold = null;
      reasons.push("long silence");
    } else {
      roomDead = true;
      hold = "nobody in chat";
    }
  }

  const avoid: Avoidance = {
    currentBeat: beatSaturated,
    topic: saturation.saturated ? saturation.topic : null,
    preferMove: beatSaturated || saturation.saturated || weDominate,
  };
  return {
    active: active && hold === null,
    reasons,
    semantics: {
      beatSaturated,
      topicSaturated: saturation.saturated,
      weDominate,
      roomDead,
      nothingNew,
      leadingTopic: saturation.topic,
      ourShare: share,
    },
    hold,
    avoid,
  };
}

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

/**
 * How much of the profile's measured emoji rate to actually aim for.
 *
 * The reference corpora disagree about it: 12.3% of messages carry an emoji
 * pooled, 4.1% in the kaicenat sample measured the same way. Aiming at the top
 * of that range put one on roughly every eighth message, which reads as
 * decoration in a fast room rather than as the occasional laugh key it is.
 * Aiming near the bottom is defensible against both measurements.
 */
const EMOJI_DAMPING = 0.45;

/**
 * The emoji named to the model, in frequency order.
 *
 * Bot.ts strips anything outside its own allowlist afterwards; naming them here
 * means the model spends its attempt on one of the keys people actually press
 * instead of having a stripped glyph removed from an otherwise good line.
 */
const EMOJI_KEYS = "\u{1F602} \u{1F923} \u{1F62D}";

const FRESHNESS_OF: Record<Act, Freshness> = {
  reflex: "moment",
  echo: "moment",
  reaction: "beat",
  reply: "beat",
  observation: "topic",
  question: "topic",
  plain: "ambient",
};

let planCounter = 0;
const nextPlanId = (): string => `p${(++planCounter).toString(36)}`;

// --- the batch -------------------------------------------------------------------------------

interface ActSlot {
  act: Act;
  anchor: RoomMessage | null;
  target: Target;
  targetName: string | null;
  echoOf: string | null;
}

/**
 * Builds the plans for one batch.
 *
 * Coordination happens here, not in the model: which real lines are worth
 * responding to, which are already taken, at most one question, replies to
 * distinct viewers, reflexes allowed to converge only during a spike.
 */
export function buildBatch(input: BatchInput): MessagePlan[] {
  const random = input.random ?? Math.random;
  const now = input.now ?? Date.now();
  const { room, stream, profile } = input;
  if (input.personas.length === 0 || input.count <= 0) return [];

  const reaction = room.reaction(now);
  const phase = reaction.phase;
  const energy = room.energy();
  const state = room.state(now);
  const latest = room.latestRealLine();
  const avoid = input.avoid ?? NO_AVOIDANCE;

  // A beat the room has already covered is not a beat to react to. The phase
  // still describes the room — it shapes length, energy and style — but act
  // allocation behaves as though the moment had passed, because for our side
  // it has. That is what "the room already reacted" is allowed to mean: the
  // batch changes, the clock does not.
  const allocationPhase: Phase = avoid.currentBeat && (phase === "spike" || phase === "elaboration") ? "decay" : phase;

  // --- anchors: real lines worth responding to, not already responded to ----
  const used = room.anchorsUsed(120_000, now);
  // The line the room is reacting to, when that beat is off limits.
  const coveredAnchorId = avoid.currentBeat ? reaction.eventId : null;
  const anchorPool = room
    .recentRealLines(10, allocationPhase === "idle" ? 90_000 : 45_000, now)
    .filter((line) => !used.has(line.id) && !line.isHistorical && line.id !== coveredAnchorId)
    .reverse(); // newest first
  const streamerAnchor = anchorPool.find((line) => line.speaker === "streamer" && now - line.at < 120_000) ?? null;
  const viewerAnchors = anchorPool.filter((line) => line.speaker === "viewer");
  const takeViewer = (predicate: (line: RoomMessage) => boolean = () => true): RoomMessage | null => {
    const index = viewerAnchors.findIndex(predicate);
    if (index === -1) return null;
    return viewerAnchors.splice(index, 1)[0] ?? null;
  };

  // --- roster: who speaks, most idle and most talkative first ----------------------------
  const roster = [...input.personas].sort((a, b) => {
    const idle = (p: PlanPersona) => {
      const last = room.lastSpokeAt(p.slot);
      return last === null ? 5 : Math.min(5, (now - last) / 60_000);
    };
    const weight = (p: PlanPersona) => (p.persona.talkFrequency + 0.2) * (1 + idle(p)) * (random() * 0.4 + 0.8);
    return weight(b) - weight(a);
  });
  const count = Math.min(input.count, roster.length * 2);

  // --- act allocation ------------------------------------------------------------------
  const slots: ActSlot[] = [];
  const addressable = (line: RoomMessage) => !isQuestion(line.text) || now - line.at < 60_000;

  // One question at most, and only when the room can take one.
  const saturation = room.saturation();
  const latestPrimary = latest !== null && !latest.streamer && isQuestion(latest.text) ? primaryConcept(latest.text) : null;
  const subjectAnswered = latestPrimary !== null && stream.answers([latestPrimary], now) !== null;
  // Our own side asking twice in a few minutes is an interview, whatever the
  // wording; a question our accounts asked and nobody answered is still open.
  const weAsked = room.recentIntents(8).some((i) => i === "ask_streamer" || i === "ask_chat");
  const questionRoom =
    allocationPhase !== "spike" &&
    !saturation.saturated &&
    !subjectAnswered &&
    !weAsked &&
    state.questionRatio < 0.25 &&
    // Viewers already asking: the room does not need another question from us.
    (state.openQuestions.length === 0 || random() < 0.25) &&
    random() < (energy === "quiet" ? 0.45 : 0.22);

  if (allocationPhase === "spike") {
    // Reflexes converge on the event; that is what a spike is. Half the batch
    // may be reflexes, one may echo a real viewer's token, the rest elaborate.
    const reflexes = Math.max(1, Math.ceil(count * 0.5));
    for (let i = 0; i < reflexes; i += 1) {
      slots.push({ act: "reflex", anchor: streamerAnchor ?? viewerAnchors[0] ?? null, target: "none", targetName: null, echoOf: null });
    }
    const echoable =
      !reaction.pileOnUsed &&
      latest !== null &&
      !latest.streamer &&
      latest.text.trim().split(/\s+/).length <= 2 &&
      !isQuestion(latest.text);
    if (echoable && slots.length < count && random() < 0.5) {
      slots.push({ act: "echo", anchor: latest, target: "none", targetName: null, echoOf: latest.text.trim() });
    }
    while (slots.length < count) {
      const anchor = takeViewer(addressable);
      slots.push({ act: slots.length % 2 === 0 ? "reaction" : "observation", anchor: anchor ?? streamerAnchor, target: anchor ? "viewer" : "none", targetName: null, echoOf: null });
    }
  } else if (allocationPhase === "elaboration") {
    if (streamerAnchor) slots.push({ act: "reaction", anchor: streamerAnchor, target: "streamer", targetName: null, echoOf: null });
    slots.push({ act: "observation", anchor: viewerAnchors[0] ?? streamerAnchor, target: "none", targetName: null, echoOf: null });
    const reply = takeViewer((line) => addressable(line) && line.text.trim().split(/\s+/).length >= 2);
    if (reply && slots.length < count) slots.push({ act: "reply", anchor: reply, target: "viewer", targetName: reply.author, echoOf: null });
    while (slots.length < count) {
      const anchor = takeViewer(addressable);
      slots.push({ act: anchor ? "reaction" : slots.length % 2 ? "plain" : "observation", anchor, target: anchor ? "viewer" : "none", targetName: null, echoOf: null });
    }
  } else {
    // Idle or decay: ordinary chat. Respond to what real people said, notice
    // what is on screen, say something plain, maybe ask one thing.
    if (streamerAnchor && now - streamerAnchor.at < 60_000) {
      slots.push({ act: "reaction", anchor: streamerAnchor, target: "streamer", targetName: null, echoOf: null });
    }
    const reply = takeViewer((line) => addressable(line) && line.text.trim().split(/\s+/).length >= 2 && now - line.at < 60_000);
    if (reply) slots.push({ act: "reply", anchor: reply, target: "viewer", targetName: reply.author, echoOf: null });
    if (questionRoom && slots.length < count) {
      slots.push({ act: "question", anchor: streamerAnchor, target: "streamer", targetName: null, echoOf: null });
    }
    let plainNext = energy === "quiet";
    while (slots.length < count) {
      const anchor = takeViewer((line) => addressable(line) && now - line.at < 75_000);
      if (anchor) {
        slots.push({ act: random() < 0.6 ? "reaction" : "observation", anchor, target: random() < 0.3 ? "viewer" : "none", targetName: null, echoOf: null });
      } else {
        slots.push({ act: plainNext ? "plain" : "observation", anchor: null, target: random() < 0.25 ? "room" : "none", targetName: null, echoOf: null });
        plainNext = !plainNext;
      }
    }
  }

  // --- assign personas ---------------------------------------------------------------
  // Questions go to the persona most inclined to ask that has not asked
  // lately; replies to the persona most inclined to talk to chat, or the one
  // who was mentioned. Everything else takes the roster in order.
  const remaining = [...roster];
  const takeBy = (score: (p: PlanPersona) => number): PlanPersona | null => {
    if (remaining.length === 0) return null;
    let best = remaining[0]!;
    let bestScore = -Infinity;
    for (const p of remaining) {
      const s = score(p);
      if (s > bestScore) {
        best = p;
        bestScore = s;
      }
    }
    remaining.splice(remaining.indexOf(best), 1);
    return best;
  };
  const assigned: { slot: ActSlot; who: PlanPersona }[] = [];
  const questionSlot = slots.find((s) => s.act === "question");
  if (questionSlot) {
    const who = takeBy((p) => {
      const askedRecently = p.memory.lastQuestion !== null && now - p.memory.lastQuestion.at < 4 * 60_000;
      return askedRecently ? -1 : p.persona.questionBias;
    });
    if (who && !(who.memory.lastQuestion !== null && now - who.memory.lastQuestion.at < 4 * 60_000)) {
      assigned.push({ slot: questionSlot, who });
    } else {
      questionSlot.act = "observation";
      questionSlot.target = "none";
      if (who) remaining.unshift(who);
    }
  }
  for (const slot of slots) {
    if (slot === questionSlot && assigned.some((a) => a.slot === slot)) continue;
    let who: PlanPersona | null;
    if (slot.act === "reply" && slot.anchor) {
      const from = (slot.anchor.login ?? slot.anchor.author).toLowerCase();
      who = takeBy((p) => (room.mentionedRecently(p.login, 3 * 60_000, now)?.from === from ? 10 : p.persona.replyToChat));
    } else {
      who = remaining.shift() ?? null;
    }
    if (!who) {
      // Roster exhausted: a second plan for a persona, but never two of the same act.
      const reuse = roster.find((p) => !assigned.some((a) => a.who === p && a.slot.act === slot.act));
      if (!reuse) break;
      who = reuse;
    }
    assigned.push({ slot, who });
  }

  // --- freshness the cadence can honour ---------------------------------------------
  // A reflex that cannot be sent inside eight seconds is a late reflex, which
  // is worse than no reflex; at a slow send clock it becomes a reaction, and
  // a reaction that would wait past its own beat becomes an observation.
  const interval = input.intervalMs ?? 0;
  for (const slot of slots) {
    if ((slot.act === "reflex" || slot.act === "echo") && interval > FRESHNESS_TTL_MS.moment * 0.6) {
      slot.act = "reaction";
      slot.echoOf = null;
    }
    if ((slot.act === "reaction" || slot.act === "reply") && interval > FRESHNESS_TTL_MS.beat * 0.6) {
      slot.act = slot.anchor ? "observation" : "plain";
      if (slot.act === "plain") slot.target = "none";
    }
  }

  // --- style per plan ------------------------------------------------------------------
  const plans: MessagePlan[] = [];
  for (const { slot, who } of assigned) {
    plans.push(stylePlan(slot, who, { room, stream, profile, phase, energy, reaction, latest, avoid, realisedEmojiRate: input.realisedEmojiRate, random, now }));
  }
  return plans;
}

/**
 * Whether the batch was re-aimed away from a beat the room has already
 * reacted to — the exact condition that makes adaptive cadence go quiet.
 * Steering off a covered topic is ordinary content control and is not
 * counted here.
 */
export function wasRerouted(plans: MessagePlan[]): boolean {
  return plans.some((p) => p.avoidBeat || p.reroutedFrom !== null);
}

function stylePlan(
  slot: ActSlot,
  who: PlanPersona,
  ctx: {
    room: Room;
    stream: StreamState;
    profile: ActiveProfile;
    phase: Phase;
    energy: Energy;
    reaction: ReturnType<Room["reaction"]>;
    latest: ReturnType<Room["latestRealLine"]>;
    avoid: Avoidance;
    realisedEmojiRate: number | null;
    random: () => number;
    now: number;
  },
): MessagePlan {
  const { persona, mood, memory } = who;
  const { room, stream, profile, phase, energy, reaction, avoid, random, now } = ctx;
  const act = slot.act;
  const crowded = energy === "busy" || energy === "chaotic";
  const trait = (key: Parameters<typeof effectiveTrait>[2]) => effectiveTrait(persona, mood, key, random);
  const verbosity = trait("verbosity");
  const capsBias = trait("capsBias");
  const emoteUsage = trait("emoteUsage");
  const reactionIntensity = trait("reactionIntensity");

  // --- length --------------------------------------------------------------------------------
  const weights = lengthWeights(profile);
  const scale = (buckets: string[], factor: number) => {
    for (const b of buckets) if (weights[b] !== undefined) weights[b] = (weights[b] ?? 0) * factor;
  };
  const MID = ["4", "5", "6", "7"];
  const LONG = ["8+"];
  if (act === "reflex" || act === "echo") {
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
      scale(["1"], 0.6);
      scale(MID, 1.5);
      scale(LONG, 2);
    }
    if (crowded) {
      scale(MID, 0.6);
      scale(LONG, 0.2);
    }
    scale(MID, 0.6 + verbosity * 0.8);
    scale(LONG, 0.4 + verbosity * 1.2);
    if (act === "question" || act === "reply") scale(["1"], 0.15);
    if (act === "observation") scale(["1"], 0.3);
  }
  const bucket = pick(weights, random);
  let targetWords: number;
  if (bucket === "8+") targetWords = 8 + Math.floor(random() * (4 + verbosity * 8));
  else targetWords = Number(bucket);
  const lengthClass = classOf(targetWords);

  // --- casing ---------------------------------------------------------------------------------
  const casingRef = profile.metrics.casing;
  const casing: Record<Casing, number> = { caps: casingRef.caps, lower: casingRef.lower, natural: casingRef.mixed, mixed: 0 };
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
  let punctuation: "none" | "natural" = "none";
  if (act === "question") {
    const questionMarkShare = profile.metrics.question > 0 ? Math.min(1, 2.1 / profile.metrics.question) : 0.4;
    if (random() < questionMarkShare) punctuation = "natural";
  } else {
    const p = (profile.metrics.punctuation.any / 100) * (1.5 - persona.habits.punctuationAvoidance);
    if (random() < p) punctuation = "natural";
  }

  // --- emoji ----------------------------------------------------------------------------------------
  let emojiP = (profile.metrics.emoji / 100) * EMOJI_DAMPING;
  emojiP *= 0.4 + emoteUsage * 1.2;
  if (phase === "spike" || phase === "elaboration") emojiP *= 1.4;
  if (act === "question" || act === "plain") emojiP *= 0.3;
  const recentEmoji = memory.recentStyles.slice(-2).filter((s) => s.emoji).length;
  if (recentEmoji >= 2) emojiP *= 0.25;
  else if (recentEmoji === 1) emojiP *= 0.6;
  const reference = profile.metrics.emoji / 100;
  if (ctx.realisedEmojiRate !== null && ctx.realisedEmojiRate > reference * 1.5) emojiP *= 0.5;
  let emoji: "none" | "optional" | "cluster" = "none";
  if (random() < Math.min(0.6, emojiP)) {
    emoji = phase === "spike" && reaction.salience > 0.5 && random() < 0.3 ? "cluster" : "optional";
  }

  // --- emotes -----------------------------------------------------------------------------------------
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
  if (slot.target !== "none") situation.push(`to:${slot.target}`);
  const anchor = slot.anchor;
  if (anchor) {
    const t = anchor.text.toLowerCase();
    if (/\b(lol|lmao|haha|😂|🤣|😭)/.test(t)) situation.push("laughter");
    if (/\b(nah+|no way|what|wtf|bro+)\b/.test(t)) situation.push("disbelief");
    if (/\b(back|live|yo+|hello|hi)\b/.test(t)) situation.push("greeting");
    if (/\b(w|ww+|lets go+|let's go+|dub)\b/.test(t)) situation.push("hype");
    if (/\b(rip|died|dead|lost|fell|failed|missed)\b/.test(t)) situation.push("failure");
    if (/\b(won|clutch|insane|crazy|got it|finally)\b/.test(t)) situation.push("success");
    if (anchor.speaker === "streamer") situation.push("streamer-said");
  }
  for (const used of recentSlang(memory, 10 * 60_000, now)) situation.push(`avoid:${used}`);

  const freshness = FRESHNESS_OF[act];
  const relation: Relation = phase === "spike" ? "close" : anchor ? "close" : act === "plain" ? "loose" : "moderate";
  return {
    planId: nextPlanId(),
    login: who.login,
    slot: who.slot,
    act,
    target: slot.target,
    targetName: slot.targetName,
    anchorId: anchor?.id ?? null,
    anchorText: anchor?.text ?? null,
    anchorSpeaker: anchor ? (anchor.speaker === "streamer" ? "streamer" : "viewer") : null,
    relation,
    lengthClass,
    targetWords,
    questionAllowed: act === "question",
    phase,
    energy,
    casing: chosenCasing,
    stretch,
    punctuation,
    emoji,
    emotes,
    emoteOnly,
    echoOf: slot.echoOf,
    situation,
    avoidTopic: avoid.topic,
    avoidBeat: avoid.currentBeat,
    // A reflex or an echo that survives a covered beat would be reacting to
    // the thing the room is done with; the allocation already moved it, and
    // this records what it moved from so the reroute can be counted.
    reroutedFrom: avoid.currentBeat && (phase === "spike" || phase === "elaboration") && act !== "reflex" && act !== "echo" ? "reflex" : null,
    freshness,
    createdAt: now,
    expiresAt: now + FRESHNESS_TTL_MS[freshness],
    roomVersion: room.version,
    decisiveVersion: room.decisiveVersion,
    groundingVersion: stream.groundingVersion,
    roomCursor: room.cursor,
    profileId: profile.id,
  };
}

/** A single plan, for callers that only need one (the offline harness). */
export function buildPlan(input: Omit<BatchInput, "count" | "personas"> & { persona: PlanPersona }): MessagePlan | null {
  return buildBatch({ ...input, personas: [input.persona], count: 1 })[0] ?? null;
}

// --- the brief --------------------------------------------------------------------------------------------

const ACT_BRIEF: Record<Act, string> = {
  reflex: "reflex to the moment, no thought",
  echo: "join the pile-on: same idea as the echoed line, shorter or identical",
  reaction: "react",
  observation: "notice one small specific thing",
  reply: "reply to",
  question: "one short genuine question nobody asked",
  plain: "plain low-energy remark, no slang needed",
};

function lengthLine(plan: MessagePlan): string {
  switch (plan.lengthClass) {
    case "one":
      return "one word";
    case "short":
      return `${plan.targetWords} words`;
    case "medium":
      return `~${plan.targetWords} words, a fragment`;
    default:
      return `up to ${plan.targetWords} words, one thought`;
  }
}

/**
 * One plan as one compact line for the batch prompt. No percentages, no
 * numbers the model could hit literally beyond the word count.
 */
export function planLine(plan: MessagePlan): string {
  const parts: string[] = [`${plan.planId} · as ${plan.login}`];
  let act = ACT_BRIEF[plan.act];
  if (plan.act === "echo" && plan.echoOf) act = `${act} — echo "${plan.echoOf}"`;
  else if (plan.act === "reply" && plan.anchorText) act = `reply to ${plan.targetName ?? "that viewer"}: "${plan.anchorText.slice(0, 80)}" (no @)`;
  else if (plan.anchorText && (plan.act === "reaction" || plan.act === "reflex" || plan.act === "observation")) {
    act = `${act} — ${plan.anchorSpeaker === "streamer" ? "the streamer said" : "a viewer said"} "${plan.anchorText.slice(0, 80)}"`;
  } else if (plan.act === "question") act = `${act}, to the streamer`;
  else if (plan.target === "streamer") act = `${act}, aimed at the streamer`;
  else if (plan.target === "room") act = `${act}, to the room`;
  parts.push(act);
  if (plan.emoteOnly) parts.push(`only the emote ${plan.emoteOnly}, maybe repeated 2–3 times`);
  else parts.push(lengthLine(plan));
  const style: string[] = [];
  if (!plan.emoteOnly) {
    if (plan.casing === "caps") style.push("ALL CAPS");
    else if (plan.casing === "lower") style.push("lowercase");
    else if (plan.casing === "mixed") style.push("caps with a slipped shift key");
    if (plan.stretch) style.push("one stretched vowel ok");
    style.push(plan.punctuation === "none" ? "no punctuation" : "punctuation only if it means something");
    // Named, not described. Left to itself the model picks a glyph that fits
    // the mood, which is how an angry-devil face ends up on a message a real
    // chatter would have answered with a laugh key or nothing.
    if (plan.emoji === "cluster") style.push(`a small cluster of one emoji ok (${EMOJI_KEYS})`);
    else if (plan.emoji === "optional") style.push(`one trailing emoji ok (${EMOJI_KEYS}), or none`);
    else style.push("no emoji");
    if (plan.act !== "question") style.push("not a question");
  }
  if (style.length > 0) parts.push(style.join(", "));
  return parts.join(" · ");
}

// --- post-generation classification ---------------------------------------------------------------------

const IMPERATIVE = /^(play|show|go|turn|put|do|stop|try|use|get|open|check|mute|unmute|drink|eat|sleep|say|read|look|watch|bring|call|sub|gift)\b/i;

/**
 * The behaviour class of a message, derived from its text and the plan it
 * came from. Deterministic and local: the model is never asked to label
 * itself. The label exists for repetition control and diagnostics only.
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
 * back as a sentence is the over-composition this whole pass exists to stop.
 */
export function overLength(message: string, plan: MessagePlan): boolean {
  const words = message.trim().split(/\s+/).length;
  if (plan.emoteOnly) return false;
  if (plan.lengthClass === "one") return words >= 6;
  if (plan.lengthClass === "short") return words >= 9;
  if (plan.lengthClass === "medium") return words >= 16;
  return words >= 40;
}
