import { app } from "electron";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Loads the runtime knowledge and hands it to the prompt verbatim.
 *
 * The rich markdown (SEMANTIC_CHAT, VARIATION, PHRASE_FAMILIES,
 * SLANG_KNOWLEDGE, COMMUNITY_STYLE) stays the human-readable source of truth.
 * What reaches the model is a deliberately curated runtime core written as
 * prompt text (`RUNTIME_CORE.md`), plus channel-scoped community notes
 * (`communities/<login>.md`, falling back to `communities/default.md`).
 *
 * Nothing is compressed automatically any more. The old lead-sentence
 * compressor kept "in a large chat silence is the most common correct output"
 * and dropped the sentence that corrected it for small rooms, and that one
 * edit changed runtime behaviour. A prompt is edited by a person or not at all.
 *
 * Two pieces are still parsed rather than sent: the vocabulary tiers (the
 * excluded list is enforced locally after generation) and the slang lexicon
 * (a handful of entries retrieved per batch when the situation fits).
 */

const CORE_FILE = "RUNTIME_CORE.md";
const COMMUNITY_DIR = "communities";
const DEFAULT_COMMUNITY = "default.md";
const VOCABULARY_FILE = "VOCABULARY.md";
const LEXICON_FILE = "SLANG_KNOWLEDGE.md";

export interface KnowledgeStatus {
  ok: boolean;
  directory: string | null;
  /** The community notes file in use, relative to the knowledge directory. */
  community: string | null;
  loaded: string[];
  missing: string[];
  /** Characters in the assembled system prompt. */
  characters: number;
  approxTokens: number;
  /** Lexicon entries parsed for contextual retrieval. */
  lexiconEntries: number;
}

export interface Vocabulary {
  preferred: string[];
  uncommon: string[];
  excluded: string[];
}

const EMPTY_VOCABULARY: Vocabulary = { preferred: [], uncommon: [], excluded: [] };

/** Reads the tier bullet lists out of VOCABULARY.md. */
function parseVocabulary(markdown: string): Vocabulary {
  const result: Vocabulary = { preferred: [], uncommon: [], excluded: [] };
  let tier: keyof Vocabulary | null = null;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    const heading = /^##\s+(Preferred|Uncommon|Excluded)\s*$/i.exec(line);
    if (heading?.[1]) {
      tier = heading[1].toLowerCase() as keyof Vocabulary;
      continue;
    }
    if (line.startsWith("#")) {
      tier = null;
      continue;
    }
    if (!tier || !line.startsWith("- ")) continue;
    const term = line.slice(2).split("—")[0]?.trim();
    if (term) result[tier].push(term);
  }
  return result;
}

/** Word-boundary matcher for plain terms, substring for emoji and symbols. */
function excludedPattern(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /^[\w' ]+$/.test(term)
    ? new RegExp(`\\b${escaped}\\b`, "gi")
    : new RegExp(escaped, "g");
}

/** The prompt text of a curated file: everything after its first `---` rule. */
function promptBody(markdown: string): string {
  const index = markdown.indexOf("\n---");
  const body = index === -1 ? markdown : markdown.slice(index + 4);
  return body.replace(/\r\n/g, "\n").trim();
}

interface Section {
  number: string;
  title: string;
  body: string;
  subsections: { number: string; title: string; body: string }[];
}

/** Splits a knowledge file into its `## N. Heading` sections and `### N.M` subsections. */
function sectionsOf(markdown: string): Section[] {
  const out: Section[] = [];
  const parts = markdown.replace(/\r\n/g, "\n").split(/\n(?=## )/g);
  for (const part of parts) {
    const heading = /^##\s+(\d+)\.\s*(.*)$/m.exec(part);
    if (!heading?.[1]) continue;
    const subs = part.split(/\n(?=### )/g);
    const own = subs[0] ?? "";
    const subsections = subs.slice(1).map((sub) => {
      const h = /^###\s+(?:(\d+(?:\.\d+)+)\s+)?(.*)$/m.exec(sub);
      return { number: h?.[1] ?? "", title: h?.[2] ?? "", body: sub.trim() };
    });
    out.push({ number: heading[1], title: heading[2] ?? "", body: own.trim(), subsections });
  }
  return out;
}

/** First sentence of a line of prose, keeping short lines whole. Used for lexicon fields only. */
function leadSentence(text: string): string {
  const clean = text.replace(/\*\*/g, "").trim();
  if (clean.length <= 110) return clean;
  const match = /^((?:\d+\.\s|[^.!?]|\.(?=\S))+?[.!?])(\s|$)/.exec(clean);
  return (match?.[1] ?? clean.slice(0, 110)).trim();
}

// --- lexicon index ------------------------------------------------------------------

export interface LexiconEntry {
  terms: string[];
  meaning: string;
  fits: string;
  forced: string;
  /** Situation tags, from the section the entry lives in. */
  tags: string[];
}

/** Section number in SLANG_KNOWLEDGE.md -> situation tags. */
const LEXICON_TAGS: Record<string, string[]> = {
  "1": ["hype", "success", "failure", "reaction", "reflex", "echo"],
  "2": ["laughter", "reaction", "reflex", "elaboration"],
  "3": ["disbelief", "streamer-said", "reaction", "reflex", "observation"],
  "4": ["reply", "observation", "to:viewer"],
  "5": ["failure", "observation", "elaboration", "to:streamer"],
  "6": ["request", "mechanics", "to:streamer"],
  "7": ["request", "to:streamer"],
  "8": ["greeting", "reply"],
  "9": ["spike", "hype", "reflex"],
};

function parseLexicon(markdown: string): LexiconEntry[] {
  const entries: LexiconEntry[] = [];
  for (const section of sectionsOf(markdown)) {
    const tags = LEXICON_TAGS[section.number];
    if (!tags) continue;
    for (const sub of section.subsections) {
      const terms = [...sub.title.matchAll(/`([^`]+)`/g)].map((m) => (m[1] ?? "").trim()).filter(Boolean);
      if (terms.length === 0) continue;
      const field = (name: string): string => {
        const match = new RegExp(`\\*\\*${name}\\.\\*\\*\\s*([\\s\\S]*?)(?=\\n\\s*-\\s+\\*\\*|\\n\\s*\\n|$)`).exec(sub.body);
        return match?.[1] ? leadSentence(match[1].replace(/\s*\n\s*/g, " ")) : "";
      };
      let meaning = field("Meaning") || field("Core meaning");
      if (!meaning) {
        const opening = sub.body
          .split("\n")
          .slice(1)
          .map((l) => l.trim())
          .find((l) => l !== "" && !l.startsWith("-") && !l.startsWith("|") && !l.startsWith("#"));
        if (opening) meaning = leadSentence(opening);
      }
      if (!meaning) continue;
      entries.push({ terms, meaning, fits: field("Fits when"), forced: field("Forced when"), tags });
    }
  }
  return entries;
}

/** Near-neighbour rows from SLANG_KNOWLEDGE §11: [a, b, difference]. */
function parseNeighbours(markdown: string): [string, string, string][] {
  const section = sectionsOf(markdown).find((s) => s.number === "11");
  if (!section) return [];
  const rows: [string, string, string][] = [];
  for (const line of section.body.split("\n")) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 3 || cells[0] === "A") continue;
    rows.push([cells[0]!.replace(/`/g, ""), cells[1]!.replace(/`/g, ""), cells[2]!]);
  }
  return rows;
}

// --- location --------------------------------------------------------------------------

/**
 * Where the knowledge base lives, most specific first. `userData` wins so the
 * files can be edited on an installed copy without touching the install.
 */
export function candidateDirectories(): string[] {
  const dirs = [join(app.getPath("userData"), "knowledge")];
  if (process.resourcesPath) dirs.push(join(process.resourcesPath, "knowledge"));
  // Running from source: dist/main -> dist -> desktop -> apps -> repo root.
  dirs.push(join(__dirname, "..", "..", "..", "..", "knowledge"));
  return dirs;
}

// --- the knowledge base ------------------------------------------------------------------

export class KnowledgeBase {
  private directory: string | null = null;
  private channel = "";
  private system = "";
  private status: KnowledgeStatus = {
    ok: false,
    directory: null,
    community: null,
    loaded: [],
    missing: [],
    characters: 0,
    approxTokens: 0,
    lexiconEntries: 0,
  };
  private stamps = new Map<string, number>();
  private vocabulary: Vocabulary = EMPTY_VOCABULARY;
  private excludedPatterns: { term: string; pattern: RegExp }[] = [];
  private lexicon: LexiconEntry[] = [];
  private neighbours: [string, string, string][] = [];

  /** The channel whose community notes apply. */
  setChannel(channel: string): void {
    const next = channel.trim().toLowerCase();
    if (next === this.channel) return;
    this.channel = next;
    this.directory = null; // force a reload
  }

  /**
   * The standing system prompt: runtime core plus community notes, verbatim.
   * Rebuilt whenever one of the files changes on disk. "" when nothing was
   * found.
   */
  getSystemPrompt(): string {
    if (this.stale()) this.reload();
    return this.system;
  }

  getStatus(): KnowledgeStatus {
    if (this.stale()) this.reload();
    return { ...this.status, loaded: [...this.status.loaded], missing: [...this.status.missing] };
  }

  getVocabulary(): Vocabulary {
    if (this.stale()) this.reload();
    return this.vocabulary;
  }

  /**
   * The lexicon entries relevant to a batch, at most `limit`, as short lines.
   * Empty when nothing fits, and callers are expected to leave it empty
   * often: plain language is half of real chat.
   */
  relevant(situation: string[], recentLines: string[], limit = 3): string[] {
    if (this.stale()) this.reload();
    if (this.lexicon.length === 0) return [];
    const tags = new Set(situation.filter((s) => !s.startsWith("avoid:")));
    const avoid = new Set(situation.filter((s) => s.startsWith("avoid:")).map((s) => s.slice(6).toLowerCase()));
    const recent = " " + recentLines.join(" ").toLowerCase().replace(/([a-z])\1{2,}/g, "$1") + " ";
    const recentWords = new Set(recent.split(/[^a-z0-9?.…]+/).filter(Boolean));
    const excluded = new Set(this.vocabulary.excluded.map((t) => t.toLowerCase()));
    const uncommon = new Set(this.vocabulary.uncommon.map((t) => t.toLowerCase()));
    const termInRoom = (term: string): boolean => {
      const t = term.toLowerCase().replace(/([a-z])\1{2,}/g, "$1");
      if (/^[a-z0-9]+$/.test(t)) return recentWords.has(t);
      return recent.includes(` ${t} `) || recent.includes(t + " ");
    };

    const scored = this.lexicon
      .map((entry) => {
        let score = 0;
        for (const tag of entry.tags) if (tags.has(tag)) score += 1;
        if (entry.terms.some(termInRoom)) score += 1.5;
        if (entry.terms.some((t) => avoid.has(t.toLowerCase()))) score -= 3;
        if (entry.terms.every((t) => excluded.has(t.toLowerCase()))) score -= 10;
        if (entry.terms.some((t) => uncommon.has(t.toLowerCase()))) score -= 0.5;
        return { entry, score };
      })
      .filter((s) => s.score > 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const lines = scored.map(({ entry }) => {
      const parts = [`${entry.terms.slice(0, 3).map((t) => `\`${t}\``).join(" / ")}: ${entry.meaning}`];
      if (entry.forced) parts.push(`forced ${lower(entry.forced)}`);
      return parts.join(" — ");
    });

    const retrieved = new Set(scored.flatMap((s) => s.entry.terms.map((t) => t.toLowerCase())));
    const pairs = this.neighbours
      .filter(([a, b]) => retrieved.has(a.toLowerCase()) || retrieved.has(b.toLowerCase()))
      .slice(0, 1)
      .map(([a, b, diff]) => `\`${a}\` vs \`${b}\`: ${diff}`);
    return [...lines, ...pairs];
  }

  /**
   * Removes excluded vocabulary from a candidate. Stripping rather than
   * rejecting outright, because the generation has already been paid for. A
   * candidate that was mostly the excluded term is rejected.
   */
  sanitise(message: string): { text: string; removed: string[] } {
    if (this.stale()) this.reload();
    const removed: string[] = [];
    let text = message;
    for (const { term, pattern } of this.excludedPatterns) {
      pattern.lastIndex = 0;
      if (!pattern.test(text)) continue;
      pattern.lastIndex = 0;
      text = text.replace(pattern, " ");
      removed.push(term);
    }
    if (removed.length === 0) return { text: message, removed };
    text = text.replace(/\s+/g, " ").replace(/^[\s,.:;!-]+/, "").trim();
    if (text.length < message.length * 0.6) return { text: "", removed };
    return { text, removed };
  }

  private watched(): string[] {
    return [CORE_FILE, this.communityFile(), join(COMMUNITY_DIR, DEFAULT_COMMUNITY), VOCABULARY_FILE, LEXICON_FILE];
  }

  private communityFile(): string {
    const safe = this.channel.replace(/[^a-z0-9_]/g, "");
    return join(COMMUNITY_DIR, `${safe || "default"}.md`);
  }

  /** True when a file has changed, appeared or vanished since the last read. */
  private stale(): boolean {
    if (this.directory === null) return true;
    for (const file of this.watched()) {
      const path = join(this.directory, file);
      const previous = this.stamps.get(file);
      let current: number | null = null;
      try {
        current = statSync(path).mtimeMs;
      } catch {
        current = null;
      }
      if (previous === undefined && current === null) continue;
      if (previous !== (current ?? undefined)) return true;
    }
    return false;
  }

  private reload(): void {
    this.directory = candidateDirectories().find((dir) => existsSync(join(dir, CORE_FILE))) ?? null;
    this.stamps.clear();
    const loaded: string[] = [];
    const missing: string[] = [];
    this.lexicon = [];
    this.neighbours = [];
    this.vocabulary = EMPTY_VOCABULARY;

    const read = (file: string): string | null => {
      if (this.directory === null) return null;
      try {
        const path = join(this.directory, file);
        this.stamps.set(file, statSync(path).mtimeMs);
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    };

    const core = read(CORE_FILE);
    if (core) loaded.push(CORE_FILE);
    else missing.push(CORE_FILE);

    let communityName: string | null = this.communityFile();
    let community = read(communityName);
    if (!community) {
      communityName = join(COMMUNITY_DIR, DEFAULT_COMMUNITY);
      community = read(communityName);
    }
    if (community) loaded.push(communityName);
    else {
      missing.push(join(COMMUNITY_DIR, DEFAULT_COMMUNITY));
      communityName = null;
    }

    const vocabulary = read(VOCABULARY_FILE);
    if (vocabulary) {
      this.vocabulary = parseVocabulary(vocabulary);
      loaded.push(VOCABULARY_FILE);
    } else missing.push(VOCABULARY_FILE);
    this.excludedPatterns = this.vocabulary.excluded.map((term) => ({ term, pattern: excludedPattern(term) }));

    const lexicon = read(LEXICON_FILE);
    if (lexicon) {
      this.lexicon = parseLexicon(lexicon);
      this.neighbours = parseNeighbours(lexicon);
      loaded.push(LEXICON_FILE);
    } else missing.push(LEXICON_FILE);

    const parts: string[] = [];
    if (core) parts.push(promptBody(core));
    if (community) parts.push(promptBody(community));
    this.system = parts.join("\n\n");

    this.status = {
      ok: core !== null,
      directory: this.directory,
      community: communityName,
      loaded,
      missing,
      characters: this.system.length,
      approxTokens: Math.ceil(this.system.length / 4),
      lexiconEntries: this.lexicon.length,
    };
  }
}

const lower = (text: string): string => (text ? text.charAt(0).toLowerCase() + text.slice(1) : text);
