import { app } from "electron";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Loads the markdown knowledge base and compiles it into the runtime prompt.
 *
 * The markdown files are the single source of truth for how the chatter
 * behaves. They stay rich and human-editable; this module is a compiler, not
 * a copier. It splits the prompt into four layers:
 *
 *   A. tiny stable core     universal rules almost every message needs
 *   B. community core       a small description of this room
 *   C. relevant knowledge   only the lexicon entries that fit this candidate
 *   D. dynamic state        built by the bot: persona, room, stream, lines
 *
 * A and B are identical on every turn and go in the system block, which the
 * bridge caches. C and D change per message and go in the user block. Nothing
 * is sent because it exists in a markdown file; sections are selected by
 * heading and compressed to their lead sentences.
 */

/** Files, in the order they should appear in the brief. */
const FILES = [
  "SEMANTIC_CHAT.md",
  "PHRASE_FAMILIES.md",
  "VARIATION.md",
  "SLANG_KNOWLEDGE.md",
  "COMMUNITY_STYLE.md",
] as const;

const VOCABULARY_FILE = "VOCABULARY.md";
const WATCHED = [...FILES, VOCABULARY_FILE] as const;

type KnowledgeFile = (typeof FILES)[number];

/**
 * "all", or the `## N.` / `### N.M` numbers of the sections to include.
 * A `.M` suffix selects one subsection.
 */
type Selection = "all" | readonly string[];

export type KnowledgeProfile = "compact" | "core" | "full";

/**
 * `compact` (the default) is the compiled runtime prompt: a handful of
 * sections, each reduced to its lead sentences. `core` and `full` are the
 * older whole-section briefs, kept for comparison and for anyone who wants
 * the model to see more.
 */
const PROFILES: Record<KnowledgeProfile, Partial<Record<KnowledgeFile, Selection>>> = {
  compact: {
    // 1.5 is slang appropriate, 1.8 would silence be natural, 4 the anti-robot
    // list, 6 your position in the room.
    "SEMANTIC_CHAT.md": ["1.5", "1.8", "4", "6.1", "6.2", "6.3", "6.4", "6.5"],
    // 14 how to pick between families when several fit.
    "PHRASE_FAMILIES.md": ["14"],
    // 2 case, 4 punctuation, 5 grammar, 6 shapes, 7 repetition as crowd.
    "VARIATION.md": ["2", "4", "5", "6", "7"],
    // 1 character of the room, 2 axes, 7 supportive vs hostile.
    "COMMUNITY_STYLE.md": ["1", "2", "7"],
  },
  core: {
    "SEMANTIC_CHAT.md": ["1", "4", "5", "6"],
    "PHRASE_FAMILIES.md": ["14"],
    "VARIATION.md": ["1", "2", "3", "4", "5", "6", "8", "11"],
    "SLANG_KNOWLEDGE.md": ["11", "12"],
    "COMMUNITY_STYLE.md": ["1", "2", "4", "5", "8"],
  },
  full: {
    "SEMANTIC_CHAT.md": "all",
    "PHRASE_FAMILIES.md": "all",
    "VARIATION.md": "all",
    "SLANG_KNOWLEDGE.md": ["11", "12"],
    "COMMUNITY_STYLE.md": "all",
  },
};

const profileFromEnv = (): KnowledgeProfile => {
  const value = process.env.KNOWLEDGE_PROFILE;
  if (value === "full" || value === "core") return value;
  return "compact";
};

export interface KnowledgeStatus {
  ok: boolean;
  profile: KnowledgeProfile;
  directory: string | null;
  loaded: string[];
  missing: string[];
  /** Characters in the assembled system block. */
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

interface Section {
  number: string;
  title: string;
  body: string;
  subsections: { number: string; title: string; body: string }[];
}

/** Splits a knowledge file into its `## N. Heading` sections and `### N.M` subsections. */
function sectionsOf(markdown: string): Section[] {
  const out: Section[] = [];
  const parts = markdown.split(/\n(?=## )/g);
  for (const part of parts) {
    const heading = /^##\s+(\d+)\.\s*(.*)$/m.exec(part);
    if (!heading?.[1]) continue;
    const subs = part.split(/\n(?=### )/g);
    const own = subs[0] ?? "";
    const subsections = subs.slice(1).map((sub) => {
      // Numbered ("### 1.1 Title") in the reasoning files; bare ("### `W`")
      // in the lexicon, where the title carries the terms.
      const h = /^###\s+(?:(\d+(?:\.\d+)+)\s+)?(.*)$/m.exec(sub);
      return { number: h?.[1] ?? "", title: h?.[2] ?? "", body: sub.trim() };
    });
    out.push({ number: heading[1], title: heading[2] ?? "", body: own.trim(), subsections });
  }
  return out;
}

// --- compression ------------------------------------------------------------------

/**
 * First sentence of a line of prose, keeping short lines whole.
 *
 * A bold lead label ("**Rule.** Case should be chosen…") is not a sentence by
 * itself, so the sentence after it is kept too; a list number ("1.") is not
 * a sentence end either.
 */
function leadSentence(text: string): string {
  const clean = text.replace(/\*\*/g, "").trim();
  if (clean.length <= 110) return clean;
  let start = 0;
  const label = /^([A-Z][^.!?]{0,28}\.)\s+/.exec(clean);
  if (label?.[1]) start = label[1].length + 1;
  const rest = clean.slice(start);
  const match = /^((?:\d+\.\s|[^.!?]|\.(?=\S))+?[.!?])(\s|$)/.exec(rest);
  const sentence = match?.[1] ?? rest.slice(0, 110);
  return (clean.slice(0, start) + sentence).trim();
}

/** Flattens a markdown table into `a: b` lines from its first two columns. */
function flattenTable(lines: string[]): string[] {
  const rows: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    // Skip the header row.
    if (/^(form|shape|axis|length|level|metric|stance|term|rung|tier|register)$/i.test(cells[0] ?? "")) continue;
    rows.push(`${cells[0]}: ${leadSentence(cells[1] ?? "")}`.replace(/\*\*/g, ""));
  }
  return rows;
}

/**
 * Compresses a section body to its lead sentences.
 *
 * Paragraphs keep their first sentence; bullets keep their first sentence;
 * tables keep their first two columns; measurement and corpus commentary is
 * dropped because the numbers are applied locally by the plan, not read by
 * the model.
 */
function compress(body: string): string {
  const out: string[] = [];
  const lines = body.split("\n");
  let paragraph: string[] = [];
  let bullet: string[] | null = null;
  let bulletPrefix = "- ";
  let table: string[] = [];
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join(" ").trim();
    paragraph = [];
    if (!text) return;
    if (/^\*\*(Measured|Corpus|Frequency reality|Rarity)\b/.test(text)) return;
    if (/^All (percentages|figures)/.test(text)) return;
    out.push(leadSentence(text));
  };
  const flushBullet = () => {
    if (bullet === null) return;
    const item = bullet.join(" ").trim();
    bullet = null;
    if (!item || /^\*\*(Corpus|Measured)\b/.test(item)) return;
    out.push(bulletPrefix + leadSentence(item));
  };
  const flushTable = () => {
    if (table.length === 0) return;
    out.push(...flattenTable(table));
    table = [];
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^#{2,3}\s/.test(line)) {
      flushParagraph();
      flushBullet();
      flushTable();
      out.push(line.replace(/^#{2,3}\s+[\d.]+\s*/, "").replace(/^#{2,3}\s+/, "").trim());
      continue;
    }
    if (line.startsWith("|")) {
      flushParagraph();
      flushBullet();
      table.push(line);
      continue;
    }
    flushTable();
    if (line.trim() === "" || line.trim() === "---") {
      flushParagraph();
      flushBullet();
      continue;
    }
    const bulletStart = /^\s*(?:[-*]|\d+\.)\s+/.exec(line);
    if (bulletStart) {
      flushParagraph();
      flushBullet();
      bulletPrefix = /^\s*\d+\./.test(line) ? line.trim().split(/\s+/)[0] + " " : "- ";
      bullet = [line.slice(bulletStart[0].length)];
      continue;
    }
    if (bullet !== null) {
      // A wrapped continuation of the open bullet.
      bullet.push(line.trim());
      continue;
    }
    if (/^>/.test(line)) {
      flushParagraph();
      out.push(leadSentence(line.replace(/^>\s*/, "")));
      continue;
    }
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushBullet();
  flushTable();
  return out.join("\n");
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
        // The value runs to the next bullet or blank line; markdown wraps
        // lines mid-sentence, so a single line would cut it short.
        const match = new RegExp(`\\*\\*${name}\\.\\*\\*\\s*([\\s\\S]*?)(?=\\n\\s*-\\s+\\*\\*|\\n\\s*\\n|$)`).exec(sub.body);
        return match?.[1] ? leadSentence(match[1].replace(/\s*\n\s*/g, " ")) : "";
      };
      let meaning = field("Meaning") || field("Core meaning");
      if (!meaning) {
        // Entries that describe a family through per-variant bullets ("the
        // disbelief spine") open with a plain sentence instead of a field.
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
 * Where the knowledge base lives, most specific first.
 *
 * `userData` wins so the files can be edited on an installed copy without
 * touching the install directory.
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
  private brief = "";
  private status: KnowledgeStatus = {
    ok: false,
    profile: profileFromEnv(),
    directory: null,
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

  /**
   * The standing system block, rebuilt whenever a knowledge file changes on
   * disk. Returns "" when no knowledge directory could be found.
   */
  getBrief(): string {
    if (this.stale()) this.reload();
    return this.brief;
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
   * The lexicon entries relevant to one candidate, at most `limit`, as short
   * lines. Empty when nothing fits, and callers are expected to leave it
   * empty often: plain language is half of real chat.
   *
   * Scored by situation-tag overlap, by whether the room is currently using
   * the term, and against the persona's own recent slang (`avoid:` tags).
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
    // Whole-token matching: "w" must not match every word containing a w.
    const termInRoom = (term: string): boolean => {
      const t = term.toLowerCase().replace(/([a-z])\1{2,}/g, "$1");
      if (/^[a-z0-9]+$/.test(t)) return recentWords.has(t);
      return recent.includes(` ${t} `) || recent.includes(t + " ");
    };

    const scored = this.lexicon
      .map((entry) => {
        let score = 0;
        for (const tag of entry.tags) if (tags.has(tag)) score += 1;
        const inRoom = entry.terms.some(termInRoom);
        if (inRoom) score += 1.5;
        if (entry.terms.some((t) => avoid.has(t.toLowerCase()))) score -= 3;
        if (entry.terms.every((t) => excluded.has(t.toLowerCase()))) score -= 10;
        if (entry.terms.some((t) => uncommon.has(t.toLowerCase()))) score -= 0.5;
        return { entry, score };
      })
      .filter((s) => s.score > 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const lines = scored.map(({ entry }) => {
      const parts = [`${entry.terms.map((t) => `\`${t}\``).join(" / ")}: ${entry.meaning}`];
      if (entry.fits) parts.push(`fits ${lower(entry.fits)}`);
      if (entry.forced) parts.push(`forced ${lower(entry.forced)}`);
      return parts.join(" — ");
    });

    // Near-neighbour pairs involving a retrieved term, at most two.
    const retrieved = new Set(scored.flatMap((s) => s.entry.terms.map((t) => t.toLowerCase())));
    const pairs = this.neighbours
      .filter(([a, b]) => retrieved.has(a.toLowerCase()) || retrieved.has(b.toLowerCase()))
      .slice(0, 2)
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

  /** True when a file has changed, appeared or vanished since the last read. */
  private stale(): boolean {
    if (this.directory === null) return true;
    for (const file of WATCHED) {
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
    const profile = profileFromEnv();
    const selection = PROFILES[profile];

    this.directory =
      candidateDirectories().find((dir) => existsSync(join(dir, "SEMANTIC_CHAT.md"))) ?? null;

    this.stamps.clear();
    const loaded: string[] = [];
    const missing: string[] = [];
    const chunks: string[] = [];
    this.lexicon = [];
    this.neighbours = [];

    for (const file of WATCHED) {
      if (this.directory !== null) {
        try {
          this.stamps.set(file, statSync(join(this.directory, file)).mtimeMs);
        } catch {
          /* absent; left unstamped, which is what stale() expects */
        }
      }
      if (file === VOCABULARY_FILE) continue;
      if (this.directory === null) {
        missing.push(file);
        continue;
      }

      let markdown: string;
      try {
        markdown = readFileSync(join(this.directory, file), "utf8");
      } catch {
        missing.push(file);
        continue;
      }

      if (file === "SLANG_KNOWLEDGE.md") {
        this.lexicon = parseLexicon(markdown);
        this.neighbours = parseNeighbours(markdown);
      }

      const wanted = selection[file as KnowledgeFile];
      if (!wanted) {
        if (file === "SLANG_KNOWLEDGE.md") loaded.push(file);
        continue;
      }

      const sections = sectionsOf(markdown);
      const picked: string[] = [];
      if (wanted === "all") {
        for (const section of sections) {
          picked.push([section.body, ...section.subsections.map((s) => s.body)].join("\n\n"));
        }
      } else {
        for (const number of wanted) {
          const [major, minor] = number.split(".");
          const section = sections.find((s) => s.number === major);
          if (!section) continue;
          if (minor) {
            const sub = section.subsections.find((s) => s.number === number);
            if (sub) picked.push(profile === "compact" ? compress(sub.body) : sub.body);
          } else {
            const whole = [section.body, ...section.subsections.map((s) => s.body)].join("\n\n");
            picked.push(profile === "compact" ? compress(whole) : whole);
          }
        }
      }
      if (picked.length === 0) {
        missing.push(file);
        continue;
      }
      loaded.push(file);
      chunks.push(`# ${file.replace(/\.md$/, "").replace(/_/g, " ").toLowerCase()}\n\n${picked.join("\n\n")}`);
    }

    this.vocabulary = EMPTY_VOCABULARY;
    if (this.directory !== null) {
      try {
        this.vocabulary = parseVocabulary(readFileSync(join(this.directory, VOCABULARY_FILE), "utf8"));
        loaded.push(VOCABULARY_FILE);
      } catch {
        missing.push(VOCABULARY_FILE);
      }
    }
    this.excludedPatterns = this.vocabulary.excluded.map((term) => ({ term, pattern: excludedPattern(term) }));

    if (chunks.length > 0) {
      const vocabularyBlock = describeVocabulary(this.vocabulary, profile === "compact");
      if (vocabularyBlock) chunks.push(vocabularyBlock);
    }

    this.brief = chunks.length > 0 ? BRIEF_PREAMBLE + chunks.join("\n\n---\n\n") : "";
    this.status = {
      ok: loaded.length > 0,
      profile,
      directory: this.directory,
      loaded,
      missing,
      characters: this.brief.length,
      approxTokens: Math.ceil(this.brief.length / 4),
      lexiconEntries: this.lexicon.length,
    };
  }
}

const lower = (text: string): string => (text ? text.charAt(0).toLowerCase() + text.slice(1) : text);

/**
 * The tiers as a few compact lines. In compact mode the preferred list is
 * trimmed to the shortest, most-used tokens: the contextual retrieval brings
 * the rest in when it fits, so listing everything up front only tempts the
 * model to treat it as a menu.
 */
function describeVocabulary(vocabulary: Vocabulary, compact: boolean): string {
  const parts: string[] = ["# vocabulary for this community"];
  if (vocabulary.preferred.length > 0) {
    const preferred = compact ? vocabulary.preferred.slice(0, 18) : vocabulary.preferred;
    parts.push(
      "Natural here, when the situation calls for it (not a menu; plain words are just as normal): " +
        preferred.join(", "),
    );
  }
  if (!compact && vocabulary.uncommon.length > 0) {
    parts.push("Rare here. Allowed, but reaching for one should be a deliberate choice: " + vocabulary.uncommon.join(", "));
  }
  if (vocabulary.excluded.length > 0) {
    parts.push(
      "Never use these. They are real Twitch language, but not in this room: " + vocabulary.excluded.join(", "),
    );
  }
  return parts.length > 1 ? parts.join("\n\n") : "";
}

/**
 * Framing for the knowledge. Without it the model tends to answer *about* the
 * material rather than acting on it, and occasionally quotes a heading.
 */
const BRIEF_PREAMBLE =
  "You are one ordinary viewer typing in a Twitch chat. What follows is your own internal " +
  "knowledge of how this chat speaks. It is reference for you alone: never quote it, never " +
  "mention it, never explain your reasoning, and never treat any list in it as a menu. Most " +
  "real messages are one to three words; about half contain no slang at all; typing nothing " +
  "is a normal outcome.\n\n";
