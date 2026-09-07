#!/usr/bin/env node
/**
 * Corpus and session analyser.
 *
 * Measures the surface-style distributions the runtime calibrates against
 * (length, casing, punctuation, stretching, questions, emoji, emote-only,
 * timing) over one or more sources, and writes the result as a dated snapshot
 * into a profile file under `knowledge/profiles/`. Snapshots are appended,
 * never overwritten, so drift between scrapes stays visible.
 *
 * Sources it understands:
 *   - the raw Twitch VOD page dump (`*.txt`, timestamp-keyed)
 *   - an ExportComments `.xlsx` (zip of XML; no dependency needed)
 *   - aligned session recordings written by the app (`*.jsonl`, one event
 *     per line — see `recorder.ts`)
 *
 * Usage:
 *   node scripts/analyse-corpus.cjs                       # measure the reference corpus, print
 *   node scripts/analyse-corpus.cjs --write               # ...and append a snapshot to the profile
 *   node scripts/analyse-corpus.cjs --session <file.jsonl> [--profile <id>] [--write]
 *   node scripts/analyse-corpus.cjs --messages <file.txt> # one message per line, for ad-hoc checks
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.join(__dirname, "..", "..", "..");
const CORPUS = path.join(ROOT, "knowledge", "corpus");
const PROFILES = path.join(ROOT, "knowledge", "profiles");

// --- shared measurement -------------------------------------------------------
// Kept in one place and mirrored by `metrics.ts` in the app, so the runtime
// measures sent messages with exactly the same definitions as the corpus.

const EMOJI = /\p{Extended_Pictographic}/u;
const EMOTE_CODE = /^[A-Za-z][A-Za-z0-9]{2,}$/;
const KNOWN_GLOBAL_EMOTES = new Set([
  "LUL", "Kappa", "NotLikeThis", "BloodTrail", "HeyHeyGuys", "TwitchConHYPE", "CoolStoryBob",
  "CarlSmile", "PogChamp", "KEKW", "OMEGALUL", "Sadge", "monkaS", "PepeLaugh", "EZ", "Clap",
]);

function words(text) {
  return text.trim().split(/\s+/).filter(Boolean);
}

function isQuestion(text) {
  const t = text.trim();
  if (t.includes("?")) return true;
  if (/\bor\s+(nah|not|what)\b/i.test(t)) return true;
  return /^(who|what|whats|when|where|why|how|which|is|are|was|were|do|does|did|can|could|will|would|any|anyone|u |you )\b/i.test(t);
}

/** True when every token looks like an emote code (channel or global). */
function isEmoteOnly(text, channelEmotes) {
  const tokens = words(text);
  if (tokens.length === 0) return false;
  return tokens.every(
    (tok) =>
      channelEmotes.has(tok) ||
      KNOWN_GLOBAL_EMOTES.has(tok) ||
      (EMOTE_CODE.test(tok) && /^[a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(tok)),
  );
}

function measure(rows, options = {}) {
  const channelEmotes = options.channelEmotes ?? new Set();
  const n = rows.length;
  const counts = {
    oneWord: 0, leThree: 0, geEight: 0, caps: 0, lower: 0, mixed: 0, withLetters: 0,
    punctuation: 0, terminalStop: 0, question: 0, stretch: 0, emoji: 0, emoteOnly: 0,
    atDirected: 0, exclaim: 0,
  };
  const lengths = [];
  const histogram = {};
  for (const row of rows) {
    const text = row.text;
    const w = words(text);
    lengths.push(w.length);
    const bucket = w.length >= 8 ? "8+" : String(w.length);
    histogram[bucket] = (histogram[bucket] ?? 0) + 1;
    if (w.length === 1) counts.oneWord += 1;
    if (w.length <= 3) counts.leThree += 1;
    if (w.length >= 8) counts.geEight += 1;
    const letters = text.replace(/[^A-Za-z]/g, "");
    if (letters.length > 0) {
      counts.withLetters += 1;
      if (letters === letters.toUpperCase()) counts.caps += 1;
      else if (letters === letters.toLowerCase()) counts.lower += 1;
      else counts.mixed += 1;
    }
    if (/[.,!?]/.test(text)) counts.punctuation += 1;
    if (/\.$/.test(text.trim()) && !/\.\.\.$/.test(text.trim())) counts.terminalStop += 1;
    if (/!/.test(text)) counts.exclaim += 1;
    if (isQuestion(text)) counts.question += 1;
    if (/([A-Za-z])\1{2,}/.test(text)) counts.stretch += 1;
    if (EMOJI.test(text)) counts.emoji += 1;
    if (isEmoteOnly(text, channelEmotes)) counts.emoteOnly += 1;
    if (/(^|\s)@\w/.test(text)) counts.atDirected += 1;
  }
  const sorted = [...lengths].sort((a, b) => a - b);
  const pct = (k, d = n) => (d === 0 ? 0 : Number(((k / d) * 100).toFixed(1)));

  // Timing, where the source carries timestamps.
  let timing = null;
  const stamped = rows.filter((r) => typeof r.t === "number").sort((a, b) => a.t - b.t);
  if (stamped.length >= 10) {
    const seconds = new Map();
    for (const r of stamped) {
      const s = Math.floor(r.t);
      seconds.set(s, (seconds.get(s) ?? 0) + 1);
    }
    const perSecond = [...seconds.values()];
    const gaps = stamped.slice(1).map((r, i) => r.t - stamped[i].t).filter((g) => g >= 0 && g < 600);
    const gsorted = [...gaps].sort((a, b) => a - b);
    timing = {
      distinctSeconds: seconds.size,
      messagesPerActiveSecond: Number((stamped.length / seconds.size).toFixed(2)),
      peakPerSecond: Math.max(...perSecond),
      gapMedianS: gsorted.length ? Number(gsorted[Math.floor(gsorted.length / 2)].toFixed(2)) : null,
      gapP90S: gsorted.length ? Number(gsorted[Math.floor(gsorted.length * 0.9)].toFixed(2)) : null,
    };
  }

  return {
    messages: n,
    length: {
      oneWord: pct(counts.oneWord),
      leThree: pct(counts.leThree),
      geEight: pct(counts.geEight),
      meanWords: n ? Number((lengths.reduce((a, b) => a + b, 0) / n).toFixed(2)) : 0,
      medianWords: n ? sorted[Math.floor(n / 2)] : 0,
      histogram,
    },
    casing: {
      caps: pct(counts.caps, counts.withLetters),
      lower: pct(counts.lower, counts.withLetters),
      mixed: pct(counts.mixed, counts.withLetters),
    },
    punctuation: {
      any: pct(counts.punctuation),
      terminalStop: pct(counts.terminalStop),
      exclaim: pct(counts.exclaim),
    },
    question: pct(counts.question),
    stretch: pct(counts.stretch),
    emoji: pct(counts.emoji),
    emoteOnly: pct(counts.emoteOnly),
    atDirected: pct(counts.atDirected),
    timing,
  };
}

// --- readers -----------------------------------------------------------------

function readTxtDump(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const stamp = /^(\d\d):(\d\d):(\d\d)$/;
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = stamp.exec(lines[i].trim());
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) j += 1;
    if (j >= lines.length) break;
    const line = lines[j].replace(/\r$/, "");
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const text = line.slice(colon + 1).trim();
    if (!text) continue;
    // Badge text is glued to the author, so the author is approximate.
    rows.push({
      t: Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]),
      author: line.slice(0, colon),
      text,
      role: "viewer",
    });
    i = j;
  }
  return rows;
}

function unzip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdOff = buffer.readUInt32LE(eocd + 16);
  const cdCount = buffer.readUInt16LE(eocd + 10);
  let p = cdOff;
  const files = {};
  for (let i = 0; i < cdCount; i += 1) {
    const comp = buffer.readUInt16LE(p + 10);
    const csize = buffer.readUInt32LE(p + 20);
    const nlen = buffer.readUInt16LE(p + 28);
    const elen = buffer.readUInt16LE(p + 30);
    const clen = buffer.readUInt16LE(p + 32);
    const loff = buffer.readUInt32LE(p + 42);
    const name = buffer.toString("utf8", p + 46, p + 46 + nlen);
    const lnlen = buffer.readUInt16LE(loff + 26);
    const lelen = buffer.readUInt16LE(loff + 28);
    const start = loff + 30 + lnlen + lelen;
    const data = buffer.subarray(start, start + csize);
    files[name] = comp === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    p += 46 + nlen + elen + clen;
  }
  return files;
}

const decodeXml = (s) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");

function readExportCommentsXlsx(file) {
  const files = unzip(fs.readFileSync(file));
  const ss = files["xl/sharedStrings.xml"].toString("utf8");
  const strings = [...ss.matchAll(/<si>(.*?)<\/si>/gs)].map((m) =>
    decodeXml([...m[1].matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((x) => x[1]).join("")),
  );
  const sheet = files["xl/worksheets/sheet1.xml"].toString("utf8");
  const rows = [];
  for (const r of sheet.matchAll(/<row[^>]*>(.*?)<\/row>/gs)) {
    const cells = {};
    for (const c of r[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(?:<v>(.*?)<\/v>)?/g)) {
      const shared = /t="s"/.test(c[2]);
      cells[c[1]] = shared ? strings[Number(c[3])] : c[3];
    }
    if (!cells.H || !cells.C || cells.H === "Comment") continue;
    rows.push({
      t: cells.F ? Number(cells.F) * 86400 : undefined,
      author: cells.C,
      text: String(cells.H).trim(),
      role: "viewer",
    });
  }
  return rows;
}

/** One event per line, as written by the app's session recorder. */
function readSessionJsonl(file) {
  const rows = [];
  const meta = { titles: new Set(), categories: new Set(), utterances: 0 };
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.kind === "meta") {
      if (event.title) meta.titles.add(event.title);
      if (event.category) meta.categories.add(event.category);
      continue;
    }
    if (event.kind === "utterance") {
      meta.utterances += 1;
      continue;
    }
    if (event.kind !== "chat" || !event.text) continue;
    rows.push({
      t: typeof event.t === "number" ? event.t / 1000 : undefined,
      author: event.author,
      text: String(event.text),
      role: event.role ?? "viewer",
      ours: event.ours === true,
    });
  }
  return { rows, meta };
}

// --- profiles ------------------------------------------------------------------

function loadProfile(id) {
  const file = path.join(PROFILES, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function appendSnapshot(id, snapshot) {
  const file = path.join(PROFILES, `${id}.json`);
  const profile = loadProfile(id);
  if (!profile) throw new Error(`no profile ${id} under ${PROFILES}`);
  profile.snapshots = profile.snapshots ?? [];
  profile.snapshots.push(snapshot);
  fs.writeFileSync(file, JSON.stringify(profile, null, 2) + "\n", "utf8");
  return file;
}

// --- main ------------------------------------------------------------------------

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : null;
}
const flag = (name) => process.argv.includes(`--${name}`);

function print(label, m) {
  console.log(`\n${label}: ${m.messages} messages`);
  console.log(
    `  length   1w ${m.length.oneWord}%  <=3 ${m.length.leThree}%  >=8 ${m.length.geEight}%  mean ${m.length.meanWords}  median ${m.length.medianWords}`,
  );
  console.log(`  casing   caps ${m.casing.caps}%  lower ${m.casing.lower}%  mixed ${m.casing.mixed}%`);
  console.log(
    `  punct    any ${m.punctuation.any}%  terminal-stop ${m.punctuation.terminalStop}%  question ${m.question}%`,
  );
  console.log(`  form     stretch ${m.stretch}%  emoji ${m.emoji}%  emote-only ${m.emoteOnly}%  @ ${m.atDirected}%`);
  if (m.timing) {
    console.log(
      `  timing   ${m.timing.messagesPerActiveSecond}/active-second, peak ${m.timing.peakPerSecond}/s, gap median ${m.timing.gapMedianS}s p90 ${m.timing.gapP90S}s`,
    );
  }
}

function main() {
  const today = new Date().toISOString().slice(0, 10);

  const messagesFile = arg("messages");
  if (messagesFile) {
    const rows = fs
      .readFileSync(messagesFile, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((text) => ({ text }));
    print(path.basename(messagesFile), measure(rows));
    return;
  }

  const sessionFile = arg("session");
  if (sessionFile) {
    const { rows, meta } = readSessionJsonl(sessionFile);
    const real = rows.filter((r) => !r.ours);
    const ours = rows.filter((r) => r.ours);
    const channelEmotes = new Set();
    print(`${path.basename(sessionFile)} — real people`, measure(real, { channelEmotes }));
    if (ours.length > 0) print(`${path.basename(sessionFile)} — our accounts`, measure(ours, { channelEmotes }));
    console.log(
      `  meta     titles: ${[...meta.titles].join(" | ") || "-"}; categories: ${[...meta.categories].join(", ") || "-"}; utterances: ${meta.utterances}`,
    );
    const profileId = arg("profile");
    if (flag("write") && profileId) {
      const file = appendSnapshot(profileId, {
        at: today,
        source: path.basename(sessionFile),
        kind: "session",
        categories: [...meta.categories],
        metrics: measure(real, { channelEmotes }),
      });
      console.log(`\nappended snapshot to ${file}`);
    }
    return;
  }

  // Default: the reference corpus, pooled the way DATASET_NOTES.md describes.
  const kai = readTxtDump(path.join(CORPUS, "test-chat-kaicenat.txt"));
  const jason = readExportCommentsXlsx(path.join(CORPUS, "twitch-chat-jasontheween.xlsx"));
  const channelEmotes = new Set([
    "kaicQM", "kaicFireMGM", "kaicPrime", "kaicDubs", "kaicENAT", "kaicSoft", "shiest50Ahh",
    "plaqueboy4K", "plaqueboyLogo", "yrgeHAHA", "mrflor4Swag", "cobymjWtf", "fanumHEARTS",
    "madi2hLoyals", "cinnaClap", "emiruTea", "databaseLOL",
  ]);
  print("kai-24h", measure(kai, { channelEmotes }));
  print("jason-survival", measure(jason, { channelEmotes }));
  const pooled = measure([...kai, ...jason], { channelEmotes });
  print("pooled (just-chatting-large)", pooled);

  if (flag("write")) {
    const file = appendSnapshot("just-chatting-large", {
      at: today,
      source: "kai-24h + jason-survival",
      kind: "corpus",
      metrics: pooled,
    });
    console.log(`\nappended snapshot to ${file}`);
  }
}

if (require.main === module) main();

module.exports = { measure, isQuestion, words, readTxtDump, readExportCommentsXlsx, readSessionJsonl };
