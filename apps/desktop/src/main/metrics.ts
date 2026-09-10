import type { ActiveProfile, ProfileMetrics } from "./profiles";
import { isQuestion } from "./room";
import { EMPTY_TOKENS, type TokenTotals } from "../shared/types";

/**
 * Measures what actually reached Twitch, and what it cost.
 *
 * Sampling a realistic length proves nothing about the messages that land in
 * chat: every gate after generation alters the population. So the sent
 * messages are measured with exactly the definitions `scripts/analyse-corpus.cjs`
 * applies to the corpus, and compared against the active profile. The
 * comparison is distribution-level over a rolling window; it never forces
 * the next message.
 *
 * The cost side is batch-aware. The number that matters is model calls per
 * successful sent message; the tokens behind it are kept by kind, because a
 * prompt that is mostly cache reads costs a tenth of one that is not.
 */

const EMOJI = /\p{Extended_Pictographic}/u;

export interface SurfaceStyle {
  words: number;
  casing: "caps" | "lower" | "mixed" | "none";
  punctuation: boolean;
  question: boolean;
  stretch: boolean;
  emoji: boolean;
  emoteOnly: boolean;
}

/** One message's surface features, by the corpus definitions. */
export function styleOf(text: string, knownEmotes: Set<string> = new Set()): SurfaceStyle {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const letters = text.replace(/[^A-Za-z]/g, "");
  let casing: SurfaceStyle["casing"] = "none";
  if (letters.length > 0) {
    if (letters === letters.toUpperCase()) casing = "caps";
    else if (letters === letters.toLowerCase()) casing = "lower";
    else casing = "mixed";
  }
  const emoteOnly =
    words.length > 0 &&
    words.every((w) => knownEmotes.has(w) || /^[a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(w) || /^(LUL|Kappa)$/.test(w));
  return {
    words: words.length,
    casing,
    punctuation: /[.,!?]/.test(text),
    question: isQuestion(text),
    stretch: /([A-Za-z])\1{2,}/.test(text),
    emoji: EMOJI.test(text),
    emoteOnly,
  };
}

export interface SentRecord {
  at: number;
  slot: number;
  identity: string;
  text: string;
  style: SurfaceStyle;
  intent: string;
  act: string;
  target: string;
  phase: string;
  slang: string[];
  topic: string | null;
  /** How old the candidate was when it went out. */
  candidateAgeMs: number;
}

export interface BatchRecord {
  at: number;
  plans: number;
  candidates: number;
  /** Candidates that passed intake into the buffer. */
  valid: number;
  latencyMs: number;
  tokens: TokenTotals;
  ok: boolean;
}

export interface RealisedDistribution {
  sample: number;
  oneWord: number;
  leThree: number;
  geEight: number;
  meanWords: number;
  medianWords: number;
  caps: number;
  lower: number;
  mixed: number;
  punctuation: number;
  question: number;
  stretch: number;
  emoji: number;
  emoteOnly: number;
}

export interface CostMetrics {
  modelCalls: number;
  sent: number;
  callsPerSent: number | null;
  inputTokensPerSent: number | null;
  outputTokensPerSent: number | null;
  costPerSent: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  candidates: number;
  dropped: number;
  droppedRate: number | null;
  stale: number;
  staleRate: number | null;
  duplicates: number;
  duplicateRate: number | null;
  semanticDuplicates: number;
  overLength: number;
}

export interface RealisedReport {
  window: RealisedDistribution;
  session: RealisedDistribution;
  reference: { id: string; calibrated: boolean; measuredFrom: string; metrics: ProfileMetrics } | null;
  cost: CostMetrics;
  warnings: string[];
  quality: string[];
}

const WINDOW = 200;
/** Fewest sent messages before a distribution comparison means anything. */
const MIN_SAMPLE = 25;

const pct = (k: number, n: number): number => (n === 0 ? 0 : Number(((k / n) * 100).toFixed(1)));

function distribution(records: SentRecord[]): RealisedDistribution {
  const n = records.length;
  const lettered = records.filter((r) => r.style.casing !== "none").length;
  const lengths = records.map((r) => r.style.words).sort((a, b) => a - b);
  return {
    sample: n,
    oneWord: pct(records.filter((r) => r.style.words === 1).length, n),
    leThree: pct(records.filter((r) => r.style.words <= 3).length, n),
    geEight: pct(records.filter((r) => r.style.words >= 8).length, n),
    meanWords: n ? Number((lengths.reduce((a, b) => a + b, 0) / n).toFixed(2)) : 0,
    medianWords: n ? (lengths[Math.floor(n / 2)] ?? 0) : 0,
    caps: pct(records.filter((r) => r.style.casing === "caps").length, lettered),
    lower: pct(records.filter((r) => r.style.casing === "lower").length, lettered),
    mixed: pct(records.filter((r) => r.style.casing === "mixed").length, lettered),
    punctuation: pct(records.filter((r) => r.style.punctuation).length, n),
    question: pct(records.filter((r) => r.style.question).length, n),
    stretch: pct(records.filter((r) => r.style.stretch).length, n),
    emoji: pct(records.filter((r) => r.style.emoji).length, n),
    emoteOnly: pct(records.filter((r) => r.style.emoteOnly).length, n),
  };
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;
}

export class Metrics {
  private sentRecords: SentRecord[] = [];
  private sessionTotals = {
    sent: 0,
    modelCalls: 0,
    failedCalls: 0,
    candidates: 0,
    validCandidates: 0,
    invalidated: 0,
    invalidatedBy: {} as Record<string, number>,
    /** Send slots that found the buffer empty. One per episode, not per retry. */
    starvation: 0,
    /** Total time the send clock spent waiting for a candidate, ms. */
    starvationMs: 0,
    starvationMaxMs: 0,
    /** Refill requests started, and what triggered them. */
    refills: 0,
    refillsBy: {} as Record<string, number>,
    /** Room passes that ingested at least one new line, and the lines they carried. */
    roomUpdates: 0,
    roomLines: 0,
    /** Dispatches attempted, whatever the outcome. */
    sendAttempts: 0,
    /** Sends Twitch or a gate refused, by reason. */
    blockedBy: {} as Record<string, number>,
    /** Adaptive cadence choosing silence, by reason. */
    semanticHolds: 0,
    semanticHoldsBy: {} as Record<string, number>,
    /** Strict cadence re-aiming a batch instead of going quiet. */
    strictReroutes: 0,
    dropped: 0,
    stale: 0,
    duplicates: 0,
    semanticDuplicates: 0,
    overLength: 0,
    tokens: { ...EMPTY_TOKENS } as TokenTotals,
  };
  private sessionAccumulator = {
    n: 0,
    oneWord: 0,
    leThree: 0,
    geEight: 0,
    words: 0,
    lettered: 0,
    caps: 0,
    lower: 0,
    mixed: 0,
    punctuation: 0,
    question: 0,
    stretch: 0,
    emoji: 0,
    emoteOnly: 0,
    lengths: [] as number[],
  };
  private latencies: number[] = [];
  private dispatchTimes: number[] = [];
  private candidateAges: number[] = [];
  private sentGaps: number[] = [];
  private lastSentAt: number | null = null;
  private lastBatch: BatchRecord | null = null;

  recordBatch(record: BatchRecord): void {
    const t = this.sessionTotals;
    t.modelCalls += 1;
    if (!record.ok) t.failedCalls += 1;
    t.candidates += record.candidates;
    t.validCandidates += record.valid;
    t.tokens.input += record.tokens.input;
    t.tokens.cacheWrite += record.tokens.cacheWrite;
    t.tokens.cacheRead += record.tokens.cacheRead;
    t.tokens.output += record.tokens.output;
    if (typeof record.tokens.costUsd === "number") t.tokens.costUsd = (t.tokens.costUsd ?? 0) + record.tokens.costUsd;
    if (!record.tokens.exact) t.tokens.exact = false;
    if (record.ok) {
      this.latencies.push(record.latencyMs);
      if (this.latencies.length > 200) this.latencies.shift();
    }
    this.lastBatch = record;
  }

  recordInvalidation(reason: string): void {
    this.sessionTotals.invalidated += 1;
    this.sessionTotals.invalidatedBy[reason] = (this.sessionTotals.invalidatedBy[reason] ?? 0) + 1;
  }

  /** The send clock found no candidate. Counted once per episode. */
  recordStarvation(): void {
    this.sessionTotals.starvation += 1;
  }

  /** The episode ended: a candidate arrived after `ms` of waiting. */
  recordStarvationEnd(ms: number): void {
    this.sessionTotals.starvationMs += Math.max(0, Math.round(ms));
    this.sessionTotals.starvationMaxMs = Math.max(this.sessionTotals.starvationMaxMs, Math.round(ms));
  }

  recordRefill(trigger: string): void {
    this.sessionTotals.refills += 1;
    this.sessionTotals.refillsBy[trigger] = (this.sessionTotals.refillsBy[trigger] ?? 0) + 1;
  }

  recordRoomUpdate(lines: number): void {
    this.sessionTotals.roomUpdates += 1;
    this.sessionTotals.roomLines += lines;
  }

  recordSendAttempt(): void {
    this.sessionTotals.sendAttempts += 1;
  }

  recordBlocked(reason: string): void {
    const key = reason.slice(0, 60);
    this.sessionTotals.blockedBy[key] = (this.sessionTotals.blockedBy[key] ?? 0) + 1;
  }

  recordSemanticHold(reason: string): void {
    this.sessionTotals.semanticHolds += 1;
    this.sessionTotals.semanticHoldsBy[reason] = (this.sessionTotals.semanticHoldsBy[reason] ?? 0) + 1;
  }

  recordStrictReroute(): void {
    this.sessionTotals.strictReroutes += 1;
  }

  /** How long one dispatch took from decision to landed message. */
  recordDispatchMs(ms: number): void {
    this.dispatchTimes.push(Math.max(0, Math.round(ms)));
    if (this.dispatchTimes.length > 60) this.dispatchTimes.shift();
  }

  /**
   * The lead the send clock needs so a message *lands* on its target rather
   * than merely starting then. Median, never more than half the floor of the
   * configured interval, so a slow composer can never collapse the cadence.
   */
  dispatchLeadMs(cap: number): number {
    const p50 = percentile(this.dispatchTimes, 0.5);
    if (p50 === null) return 0;
    return Math.max(0, Math.min(Math.round(cap), p50));
  }

  /** The realised gap against the configured band, for the panel. */
  gapsInBand(minMs: number, maxMs: number): { inside: number; total: number } {
    const total = this.sentGaps.length;
    const inside = this.sentGaps.filter((g) => g >= minMs && g <= maxMs).length;
    return { inside, total };
  }

  recordDrop(kind: "stale" | "duplicate" | "semantic-duplicate" | "over-length" | "other"): void {
    this.sessionTotals.dropped += 1;
    if (kind === "stale") this.sessionTotals.stale += 1;
    if (kind === "duplicate") this.sessionTotals.duplicates += 1;
    if (kind === "semantic-duplicate") {
      this.sessionTotals.duplicates += 1;
      this.sessionTotals.semanticDuplicates += 1;
    }
    if (kind === "over-length") this.sessionTotals.overLength += 1;
  }

  recordSent(record: SentRecord): void {
    this.sentRecords.push(record);
    if (this.sentRecords.length > WINDOW) this.sentRecords.shift();
    this.sessionTotals.sent += 1;
    this.candidateAges.push(record.candidateAgeMs);
    if (this.candidateAges.length > 200) this.candidateAges.shift();
    if (this.lastSentAt !== null) {
      this.sentGaps.push(record.at - this.lastSentAt);
      if (this.sentGaps.length > 200) this.sentGaps.shift();
    }
    this.lastSentAt = record.at;
    const a = this.sessionAccumulator;
    a.n += 1;
    if (record.style.words === 1) a.oneWord += 1;
    if (record.style.words <= 3) a.leThree += 1;
    if (record.style.words >= 8) a.geEight += 1;
    a.words += record.style.words;
    a.lengths.push(record.style.words);
    if (a.lengths.length > 2000) a.lengths.shift();
    if (record.style.casing !== "none") {
      a.lettered += 1;
      if (record.style.casing === "caps") a.caps += 1;
      if (record.style.casing === "lower") a.lower += 1;
      if (record.style.casing === "mixed") a.mixed += 1;
    }
    if (record.style.punctuation) a.punctuation += 1;
    if (record.style.question) a.question += 1;
    if (record.style.stretch) a.stretch += 1;
    if (record.style.emoji) a.emoji += 1;
    if (record.style.emoteOnly) a.emoteOnly += 1;
  }

  /** Our realised emoji rate over the recent window, for the plan's control. */
  recentEmojiRate(window = 20): number | null {
    const recent = this.sentRecords.slice(-window);
    if (recent.length < 8) return null;
    return recent.filter((r) => r.style.emoji).length / recent.length;
  }

  recent(limit = 50): SentRecord[] {
    return this.sentRecords.slice(-limit);
  }

  totals() {
    return {
      ...this.sessionTotals,
      invalidatedBy: { ...this.sessionTotals.invalidatedBy },
      refillsBy: { ...this.sessionTotals.refillsBy },
      blockedBy: { ...this.sessionTotals.blockedBy },
      semanticHoldsBy: { ...this.sessionTotals.semanticHoldsBy },
      tokens: { ...this.sessionTotals.tokens },
      lastBatch: this.lastBatch,
      dispatchP50Ms: percentile(this.dispatchTimes, 0.5),
      latencyP50Ms: percentile(this.latencies, 0.5),
      latencyP95Ms: percentile(this.latencies, 0.95),
      lastLatencyMs: this.latencies[this.latencies.length - 1] ?? null,
      candidateAgeAtSendMs:
        this.candidateAges.length === 0
          ? null
          : Math.round(this.candidateAges.reduce((a, b) => a + b, 0) / this.candidateAges.length),
      gaps: {
        last: this.sentGaps[this.sentGaps.length - 1] ?? null,
        mean: this.sentGaps.length === 0 ? null : Math.round(this.sentGaps.reduce((a, b) => a + b, 0) / this.sentGaps.length),
        p50: percentile(this.sentGaps, 0.5),
        p90: percentile(this.sentGaps, 0.9),
        all: [...this.sentGaps],
      },
    };
  }

  private sessionDistribution(): RealisedDistribution {
    const a = this.sessionAccumulator;
    const sorted = [...a.lengths].sort((x, y) => x - y);
    return {
      sample: a.n,
      oneWord: pct(a.oneWord, a.n),
      leThree: pct(a.leThree, a.n),
      geEight: pct(a.geEight, a.n),
      meanWords: a.n ? Number((a.words / a.n).toFixed(2)) : 0,
      medianWords: sorted.length ? (sorted[Math.floor(sorted.length / 2)] ?? 0) : 0,
      caps: pct(a.caps, a.lettered),
      lower: pct(a.lower, a.lettered),
      mixed: pct(a.mixed, a.lettered),
      punctuation: pct(a.punctuation, a.n),
      question: pct(a.question, a.n),
      stretch: pct(a.stretch, a.n),
      emoji: pct(a.emoji, a.n),
      emoteOnly: pct(a.emoteOnly, a.n),
    };
  }

  /** Distribution-level warnings against the reference. Wide tolerances on purpose. */
  private warnings(window: RealisedDistribution, reference: ActiveProfile | null): string[] {
    if (!reference || window.sample < MIN_SAMPLE) return [];
    const ref = reference.metrics;
    const out: string[] = [];
    const above = (label: string, ours: number, theirs: number, factor: number, floor = 0) => {
      if (ours > Math.max(floor, theirs * factor)) out.push(`${label} materially above reference (${ours}% vs ${theirs}%)`);
    };
    const below = (label: string, ours: number, theirs: number, factor: number) => {
      if (theirs > 0 && ours < theirs * factor) out.push(`${label} materially below reference (${ours}% vs ${theirs}%)`);
    };
    above("question rate", window.question, ref.question, 2.5, 8);
    above("long-message tail (8+ words)", window.geEight, ref.length.geEight, 2.5, 10);
    below("one-word share", window.oneWord, ref.length.oneWord, 0.5);
    below("caps share", window.caps, ref.casing.caps, 0.4);
    above("caps share", window.caps, ref.casing.caps, 1.8);
    above("punctuation", window.punctuation, ref.punctuation.any, 3, 12);
    above("emoji rate", window.emoji, ref.emoji, 2.2, 20);
    below("stretching", window.stretch, ref.stretch, 0.3);
    above("stretching", window.stretch, ref.stretch, 2);
    if (window.meanWords > ref.length.meanWords * 2) {
      out.push(`mean length ${window.meanWords} words vs reference ${ref.length.meanWords}`);
    }
    return out;
  }

  /** Session-level patterns. Diagnostics, not rules. */
  private quality(): string[] {
    const recent = this.sentRecords.slice(-40);
    if (recent.length < 10) return [];
    const out: string[] = [];

    let questionRun = 0;
    let streamerRun = 0;
    for (const r of recent.slice(-6)) {
      questionRun = r.style.question ? questionRun + 1 : 0;
      streamerRun = r.target === "streamer" ? streamerRun + 1 : 0;
    }
    if (questionRun >= 3) out.push(`${questionRun} consecutive questions`);
    if (streamerRun >= 4) out.push(`${streamerRun} consecutive streamer-directed messages`);

    const byIdentity = new Map<string, SentRecord[]>();
    for (const r of recent) {
      const list = byIdentity.get(r.identity) ?? [];
      list.push(r);
      byIdentity.set(r.identity, list);
    }
    for (const [identity, records] of byIdentity) {
      if (records.length < 5) continue;
      const questions = records.filter((r) => r.style.question).length;
      if (questions / records.length > 0.5) out.push(`${identity} asking repeatedly (${questions}/${records.length})`);
      const slangCounts = new Map<string, number>();
      for (const r of records) for (const s of r.slang) slangCounts.set(s, (slangCounts.get(s) ?? 0) + 1);
      for (const [token, count] of slangCounts) {
        if (count >= 3 && count / records.length >= 0.4) out.push(`${identity} leaning on "${token}" (${count}/${records.length})`);
      }
      const caps = records.filter((r) => r.style.casing === "caps").length;
      if (records.length >= 10 && caps / records.length > 0.85) out.push(`${identity} is becoming a caps caricature`);
      if (records.length >= 10 && caps === 0) out.push(`${identity} never uses caps`);
    }

    const topics = recent.slice(-12).map((r) => r.topic).filter((t): t is string => t !== null);
    if (topics.length >= 8) {
      const counts = new Map<string, number>();
      for (const t of topics) counts.set(t, (counts.get(t) ?? 0) + 1);
      const [top, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
      if (n / topics.length > 0.8) out.push(`topic fixation on "${top}"`);
    }

    const loud = recent.filter((r) => r.style.casing === "caps" && (r.style.stretch || r.style.emoji)).length;
    if (loud / recent.length > 0.5) out.push("excessive hype: over half of recent messages are loud");
    const plain = recent.filter(
      (r) => r.style.casing === "lower" && !r.style.emoji && !r.style.stretch && r.slang.length === 0,
    ).length;
    if (recent.length >= 20 && plain === 0) out.push("no plain low-energy messages in the last 20+");

    if (byIdentity.size >= 3) {
      const capsShares = [...byIdentity.values()]
        .filter((records) => records.length >= 5)
        .map((records) => records.filter((r) => r.style.casing === "caps").length / records.length);
      if (capsShares.length >= 3) {
        const spread = Math.max(...capsShares) - Math.min(...capsShares);
        if (spread < 0.08) out.push("persona styles collapsing together (caps share nearly identical)");
      }
    }
    return out;
  }

  report(reference: ActiveProfile | null): RealisedReport {
    const window = distribution(this.sentRecords);
    const t = this.sessionTotals;
    const promptTokens = t.tokens.input + t.tokens.cacheWrite + t.tokens.cacheRead;
    const rate = (k: number) => (t.candidates === 0 ? null : Number((k / t.candidates).toFixed(3)));
    return {
      window,
      session: this.sessionDistribution(),
      reference: reference
        ? { id: reference.id, calibrated: reference.calibrated, measuredFrom: reference.measuredFrom, metrics: reference.metrics }
        : null,
      cost: {
        modelCalls: t.modelCalls,
        sent: t.sent,
        callsPerSent: t.sent === 0 ? null : Number((t.modelCalls / t.sent).toFixed(2)),
        inputTokensPerSent: t.sent === 0 ? null : Math.round(promptTokens / t.sent),
        outputTokensPerSent: t.sent === 0 ? null : Math.round(t.tokens.output / t.sent),
        costPerSent: t.sent === 0 || t.tokens.costUsd === null ? null : Number((t.tokens.costUsd / t.sent).toFixed(4)),
        latencyP50Ms: percentile(this.latencies, 0.5),
        latencyP95Ms: percentile(this.latencies, 0.95),
        candidates: t.candidates,
        dropped: t.dropped,
        droppedRate: rate(t.dropped),
        stale: t.stale,
        staleRate: rate(t.stale),
        duplicates: t.duplicates,
        duplicateRate: rate(t.duplicates),
        semanticDuplicates: t.semanticDuplicates,
        overLength: t.overLength,
      },
      warnings: this.warnings(window, reference),
      quality: this.quality(),
    };
  }
}
