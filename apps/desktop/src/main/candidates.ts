import type { MessagePlan } from "./plan";
import { Room, isQuestion, primaryConcept } from "./room";
import type { StreamState } from "./stream";

/**
 * The candidate buffer.
 *
 * Generation is decoupled from sending: one model call fills the buffer with
 * several candidates for several accounts, and the room's send clock drains
 * it one message at a time. What keeps that honest is invalidation: a
 * candidate is thrown away the moment the room has moved past it, and only
 * then. Freshness is semantic, not a message count — four "lol"s do not
 * invalidate a reflex; one streamer correction invalidates a question.
 */

export interface Candidate {
  id: string;
  plan: MessagePlan;
  login: string;
  slot: number;
  text: string;
  intent: string;
  createdAt: number;
  roomCursor: number;
  decisiveVersion: number;
  groundingVersion: number;
  expiresAt: number;
  /** Review first: waiting on the review page, or approved there. Unset when not reviewing. */
  review?: "pending" | "approved";
  reviewedBy?: string;
}

export type InvalidReason =
  | "expired"
  | "account-unavailable"
  | "grounding-changed"
  | "moment-passed"
  | "answered"
  | "already-asked"
  | "duplicate"
  | "anchor-gone"
  | "stale-context"
  | "unknown-emote"
  | "session-reset"
  | "cleared";

export interface Invalidation {
  candidate: Candidate;
  reason: InvalidReason;
  detail: string;
}

export interface PruneContext {
  now: number;
  room: Room;
  stream: StreamState;
  /** Slots with a live Twitch session. */
  sendable: Set<number>;
  /** Emote codes observed in this channel. */
  knownEmotes: Set<string>;
}

/** Looks like a channel emote code: lowercase prefix then a capital. */
const EMOTE_SHAPE = /^[a-z0-9]{2,}[A-Z][A-Za-z0-9]*$/;

let candidateCounter = 0;

export class CandidateBuffer {
  private items: Candidate[] = [];

  add(plan: MessagePlan, text: string, intent: string, now = Date.now()): Candidate {
    const candidate: Candidate = {
      id: `k${(++candidateCounter).toString(36)}`,
      plan,
      login: plan.login,
      slot: plan.slot,
      text,
      intent,
      createdAt: now,
      roomCursor: plan.roomCursor,
      decisiveVersion: plan.decisiveVersion,
      groundingVersion: plan.groundingVersion,
      expiresAt: plan.expiresAt,
    };
    this.items.push(candidate);
    return candidate;
  }

  all(): Candidate[] {
    return [...this.items];
  }

  size(): number {
    return this.items.length;
  }

  remove(id: string): void {
    this.items = this.items.filter((c) => c.id !== id);
  }

  /** Empties the buffer, reporting every candidate as invalidated. */
  clear(reason: InvalidReason, detail: string): Invalidation[] {
    const out = this.items.map((candidate) => ({ candidate, reason, detail }));
    this.items = [];
    return out;
  }

  /**
   * Throws away candidates the room has moved past. Returns what was removed
   * and why, so every invalidation is counted and logged.
   */
  prune(ctx: PruneContext): Invalidation[] {
    const out: Invalidation[] = [];
    const keep: Candidate[] = [];
    for (const candidate of this.items) {
      const verdict = this.judge(candidate, ctx);
      if (verdict) out.push({ candidate, ...verdict });
      else keep.push(candidate);
    }
    this.items = keep;
    return out;
  }

  private judge(candidate: Candidate, ctx: PruneContext): { reason: InvalidReason; detail: string } | null {
    const { now, room, stream } = ctx;
    const plan = candidate.plan;
    const age = now - candidate.createdAt;

    if (now >= candidate.expiresAt) return { reason: "expired", detail: `${plan.freshness} candidate outlived its ${Math.round((candidate.expiresAt - candidate.createdAt) / 1000)}s` };
    if (!ctx.sendable.has(candidate.slot)) return { reason: "account-unavailable", detail: `slot ${candidate.slot} is no longer signed in` };

    // Something the streamer established. A question, a streamer-directed
    // line or a reaction to the streamer's own words is wrong by construction
    // once the ground moved; a plain remark or a viewer reply is not.
    if (stream.groundingVersion !== candidate.groundingVersion) {
      if (plan.act === "question" || plan.target === "streamer" || plan.anchorSpeaker === "streamer") {
        return { reason: "grounding-changed", detail: "the streamer established something new" };
      }
    }

    // A decisive line: a loud real line, a correction, a reaction starting.
    // Reflexes and echoes are about the moment that just ended; anything
    // written before the new moment and older than a few seconds is late.
    if (room.decisiveVersion !== candidate.decisiveVersion) {
      if ((plan.act === "reflex" || plan.act === "echo") && age > 3_000) return { reason: "moment-passed", detail: "a new moment replaced the one this reflex was for" };
      if (plan.act === "reaction" && age > 12_000) return { reason: "moment-passed", detail: "a decisive line arrived after this reaction was written" };
    }

    // The line this responds to is gone (deleted) or the room has buried it.
    if (plan.anchorId && room.messageById(plan.anchorId) === null && plan.anchorSpeaker !== null) {
      return { reason: "anchor-gone", detail: "the line it responded to was removed" };
    }

    if (plan.act === "question" || isQuestion(candidate.text)) {
      const primary = primaryConcept(candidate.text);
      const answered = primary ? stream.answers([primary], now) : null;
      if (answered) return { reason: "answered", detail: `${answered.subject} = ${answered.value}` };
      // Someone else asked it while this waited.
      const asked = room.openQuestions().some((q) => sameQuestion(q, candidate.text));
      if (asked) return { reason: "already-asked", detail: "a viewer asked the same thing" };
    }

    // Semantic staleness: informative real lines that arrived after the plan
    // was built. Reflexes tolerate many; a reply tolerates few, because the
    // conversation has visibly moved.
    const since = room.realLinesSince(candidate.roomCursor);
    const informative = since.filter((line) => !Room.isLowInformation(line.text)).length;
    const limit = plan.act === "reply" ? 6 : plan.act === "observation" || plan.act === "reaction" ? 10 : plan.act === "question" ? 12 : 16;
    if (informative >= limit) return { reason: "stale-context", detail: `${informative} informative lines arrived since it was planned` };

    // Someone (real or ours) said this in the meantime.
    const verdict = room.isDuplicate(candidate.text, candidate.intent, { pileOn: plan.act === "echo" });
    if (verdict.duplicate) return { reason: "duplicate", detail: `${verdict.level} duplicate of "${verdict.against ?? ""}"` };

    // An emote code that has not rendered in this channel cannot go out.
    const unknown = candidate.text.split(/\s+/).find((token) => EMOTE_SHAPE.test(token) && !ctx.knownEmotes.has(token));
    if (unknown) return { reason: "unknown-emote", detail: unknown };

    return null;
  }

  /**
   * The candidate to send now, or null. Prefers the account that can send,
   * then the act the room's phase wants, then whatever expires soonest.
   */
  pick(ctx: { now: number; room: Room; canSend: (slot: number) => boolean; random?: () => number; approvedOnly?: boolean }): Candidate | null {
    const random = ctx.random ?? Math.random;
    const phase = ctx.room.reaction(ctx.now).phase;
    let best: Candidate | null = null;
    let bestScore = -Infinity;
    for (const candidate of this.items) {
      // Expiry is checked here as well as in prune(). The room loop rate-limits
      // pruning, so the buffer can hold a candidate that aged out in the last
      // half second, and the send clock must never pick it.
      if (candidate.expiresAt <= ctx.now) continue;
      // Review first: nothing a reviewer has not approved ever reaches chat.
      if (ctx.approvedOnly && candidate.review !== "approved") continue;
      if (!ctx.canSend(candidate.slot)) continue;
      const plan = candidate.plan;
      let score = 1;
      if (phase === "spike") score += plan.act === "reflex" || plan.act === "echo" ? 3 : plan.act === "reaction" ? 1.5 : 0;
      else if (phase === "elaboration") score += plan.act === "observation" ? 2 : plan.act === "reaction" || plan.act === "reply" ? 1.5 : plan.act === "reflex" ? -1 : 0;
      else score += plan.act === "reply" ? 1.5 : plan.act === "reaction" ? 1 : plan.act === "reflex" || plan.act === "echo" ? -1.5 : 0.5;
      const ttl = candidate.expiresAt - candidate.createdAt;
      const remaining = Math.max(0, candidate.expiresAt - ctx.now);
      score += 1 - remaining / Math.max(1, ttl);
      score += random() * 0.3;
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best;
  }
}

/**
 * Two question texts about the same thing, cheaply. A shared primary concept
 * alone is not enough ("where is the dog" and "where did you go" both map to
 * location); it needs some shared wording too.
 */
function sameQuestion(a: string, b: string): boolean {
  const wa = new Set(a.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  const wb = new Set(b.toLowerCase().split(/\W+/).filter((w) => w.length > 2));
  if (wa.size === 0 || wb.size === 0) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  const overlap = shared / Math.min(wa.size, wb.size);
  const pa = primaryConcept(a);
  const pb = primaryConcept(b);
  if (pa && pb && pa === pb) return overlap >= 0.4;
  return overlap >= 0.7;
}
