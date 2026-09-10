import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { candidateDirectories } from "./knowledge";

/**
 * Corpus profiles: the measured surface-style distributions the runtime
 * calibrates against, one per kind of room.
 *
 * The JSON files under `knowledge/profiles/` are evidence, written by
 * `scripts/analyse-corpus.cjs` and never overwritten — every measurement is a
 * dated snapshot, so drift between scrapes stays visible. This module only
 * reads them and picks the one that matches the current stream. Policy (how a
 * distribution is conditioned on energy, reaction phase or persona) lives in
 * `plan.ts`, not here, so the numbers in the JSON stay pure measurements.
 *
 * A profile with no snapshot of its own is *uncalibrated*: it borrows the
 * measurements of the profile it is based on and says so. Nothing here invents
 * a distribution for a room we have no data on.
 */

export interface LengthMetrics {
  oneWord: number;
  leThree: number;
  geEight: number;
  meanWords: number;
  medianWords: number;
  /** Word-count buckets "1".."7" and "8+", as raw counts. */
  histogram: Record<string, number>;
}

export interface ProfileMetrics {
  messages: number;
  length: LengthMetrics;
  casing: { caps: number; lower: number; mixed: number };
  punctuation: { any: number; terminalStop: number; exclaim: number };
  question: number;
  stretch: number;
  emoji: number;
  emoteOnly: number;
  atDirected: number;
  timing: {
    distinctSeconds: number;
    messagesPerActiveSecond: number;
    peakPerSecond: number;
    gapMedianS: number | null;
    gapP90S: number | null;
  } | null;
}

export interface ProfileSnapshot {
  at: string;
  source: string;
  kind: "corpus" | "session";
  categories?: string[];
  metrics: ProfileMetrics;
}

export interface CorpusProfile {
  id: string;
  label: string;
  calibrated: boolean;
  basedOn: string | null;
  sources: string[];
  match: { channels?: string[]; categories: string[]; energy: string[] };
  notes: string;
  snapshots: ProfileSnapshot[];
}

/** What the runtime actually uses: a profile plus the metrics it resolves to. */
export interface ActiveProfile {
  id: string;
  label: string;
  /** False when the numbers were borrowed from `basedOn`. */
  calibrated: boolean;
  /** Where the metrics came from, for the diagnostics panel. */
  measuredFrom: string;
  metrics: ProfileMetrics;
}

/**
 * The fallback when no profile file can be read at all. These are the pooled
 * reference-corpus numbers from DATASET_NOTES.md, duplicated here only so the
 * app degrades to the documented distribution rather than to nothing.
 */
const BUILTIN_REFERENCE: ProfileMetrics = {
  messages: 709,
  length: {
    oneWord: 53.6,
    leThree: 77,
    geEight: 5.4,
    meanWords: 2.56,
    medianWords: 1,
    histogram: { "1": 380, "2": 101, "3": 65, "4": 50, "5": 38, "6": 28, "7": 9, "8+": 38 },
  },
  casing: { caps: 38.4, lower: 36.3, mixed: 25.2 },
  punctuation: { any: 5.4, terminalStop: 0.3, exclaim: 1.7 },
  question: 4.8,
  stretch: 26.4,
  emoji: 12.4,
  emoteOnly: 7.1,
  atDirected: 2.1,
  timing: null,
};

const DEFAULT_PROFILE_ID = "just-chatting-large";
/** The conservative prior used when nothing was measured for this channel. */
const GENERIC_PROFILE_ID = "generic";

export class ProfileLibrary {
  private profiles = new Map<string, CorpusProfile>();
  private directory: string | null = null;
  private loadedAt = 0;

  /** Re-reads the directory at most every few seconds; the files rarely change. */
  private load(): void {
    if (Date.now() - this.loadedAt < 5_000 && this.profiles.size > 0) return;
    this.loadedAt = Date.now();
    this.profiles.clear();
    this.directory =
      candidateDirectories()
        .map((dir) => join(dir, "profiles"))
        .find((dir) => existsSync(dir)) ?? null;
    if (this.directory === null) return;
    for (const file of readdirSync(this.directory)) {
      if (!file.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(this.directory, file), "utf8")) as CorpusProfile;
        if (parsed && typeof parsed.id === "string") this.profiles.set(parsed.id, parsed);
      } catch {
        // A malformed profile is skipped rather than taking the app down.
      }
    }
  }

  list(): CorpusProfile[] {
    this.load();
    return [...this.profiles.values()];
  }

  /** The latest snapshot's metrics, or null when the profile has none. */
  private ownMetrics(profile: CorpusProfile): ProfileSnapshot | null {
    const snapshots = profile.snapshots ?? [];
    return snapshots.length > 0 ? (snapshots[snapshots.length - 1] ?? null) : null;
  }

  private resolve(id: string, depth = 0): ActiveProfile {
    const profile = this.profiles.get(id);
    if (!profile || depth > 3) {
      return {
        id: DEFAULT_PROFILE_ID,
        label: "reference corpus (built-in)",
        calibrated: true,
        measuredFrom: "built-in DATASET_NOTES.md numbers",
        metrics: BUILTIN_REFERENCE,
      };
    }
    const own = this.ownMetrics(profile);
    if (own) {
      return {
        id: profile.id,
        label: profile.label,
        calibrated: profile.calibrated !== false,
        measuredFrom: `${own.source} (${own.at})`,
        metrics: own.metrics,
      };
    }
    // A profile with no measurement of its own no longer borrows the reference
    // corpus: KaiCenat's numbers are not a description of an unmeasured
    // channel. The conservative prior stands in until a session is recorded.
    const generic = this.profiles.get(GENERIC_PROFILE_ID);
    const prior = generic ? this.ownMetrics(generic) : null;
    return {
      id: profile.id,
      label: profile.label,
      calibrated: false,
      measuredFrom: prior ? "conservative prior (profiles/generic.json)" : "no snapshot; built-in reference numbers",
      metrics: prior?.metrics ?? BUILTIN_REFERENCE,
    };
  }

  /**
   * Picks the profile for the current stream.
   *
   * The channel decides first: a profile whose `match.channels` names this
   * login is the only kind that is a measurement of this room. Without one,
   * category and energy pick among *calibrated* profiles only when they were
   * measured on this channel too; otherwise the conservative prior applies.
   * The reference corpus never describes a channel it was not measured on.
   */
  select(category: string | null, energy: string, channel: string | null = null): ActiveProfile {
    this.load();
    const login = (channel ?? "").trim().toLowerCase();
    const all = [...this.profiles.values()];
    if (login) {
      const own = all.filter((p) => (p.match?.channels ?? []).some((c) => c.toLowerCase() === login));
      const byEnergyOwn = own.find((p) => (p.match?.energy ?? []).includes(energy));
      if (byEnergyOwn) return this.resolve(byEnergyOwn.id);
      if (own[0]) return this.resolve(own[0].id);
      return this.resolve(GENERIC_PROFILE_ID);
    }
    const cat = (category ?? "").trim().toLowerCase();
    const candidates = all;
    const exact = candidates.filter((p) =>
      (p.match?.categories ?? []).some((c) => c !== "*" && c.toLowerCase() === cat),
    );
    const byEnergy = exact.find((p) => (p.match?.energy ?? []).includes(energy));
    if (byEnergy) return this.resolve(byEnergy.id);
    if (exact[0]) return this.resolve(exact[0].id);
    // No category known: choose by energy among the Just Chatting profiles,
    // which is the only calibrated family we have.
    if (cat === "") {
      const jc = candidates.filter((p) => (p.match?.categories ?? []).some((c) => c.toLowerCase() === "just chatting"));
      const byE = jc.find((p) => (p.match?.energy ?? []).includes(energy));
      if (byE) return this.resolve(byE.id);
    }
    const wildcard = candidates.find((p) => (p.match?.categories ?? []).includes("*"));
    if (wildcard) return this.resolve(wildcard.id);
    return this.resolve(DEFAULT_PROFILE_ID);
  }

  /** The reference every realised-distribution comparison is made against. */
  reference(): ActiveProfile {
    this.load();
    return this.resolve(DEFAULT_PROFILE_ID);
  }
}
