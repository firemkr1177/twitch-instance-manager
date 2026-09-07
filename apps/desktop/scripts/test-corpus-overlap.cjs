#!/usr/bin/env node
/**
 * Corpus memorisation check.
 *
 * Nothing in the runtime retrieves or replays a stored line, and this test
 * proves it on real output: generated messages of four or more words are
 * checked for phrase overlap with the source corpus. A short reaction ("W",
 * "LOL") obviously cannot be memorised and is not checked. A distinctive
 * multi-word source line reproduced verbatim, or nearly so, fails the run.
 *
 *   node scripts/test-corpus-overlap.cjs --generated <session.jsonl|messages.txt>
 *   node scripts/test-corpus-overlap.cjs --self-test
 */

const fs = require("node:fs");
const path = require("node:path");
const { readTxtDump, readExportCommentsXlsx } = require("./analyse-corpus.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");
const CORPUS = path.join(ROOT, "knowledge", "corpus");

const MIN_WORDS = 4;
const SHINGLE = 4;
/** Share of a message's shingles found in one corpus line before it is flagged. */
const FLAG_SHARE = 0.5;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const normalise = (text) =>
  text
    .toLowerCase()
    .replace(/([a-z])\1{2,}/g, "$1")
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

function shingles(words) {
  const out = [];
  for (let i = 0; i + SHINGLE <= words.length; i += 1) out.push(words.slice(i, i + SHINGLE).join(" "));
  return out;
}

function buildIndex(lines) {
  const index = new Map();
  lines.forEach((line, id) => {
    const words = normalise(line);
    if (words.length < MIN_WORDS) return;
    for (const s of new Set(shingles(words))) {
      if (!index.has(s)) index.set(s, new Set());
      index.get(s).add(id);
    }
  });
  return index;
}

function checkMessages(messages, corpusLines) {
  const index = buildIndex(corpusLines);
  const flagged = [];
  let checked = 0;
  for (const message of messages) {
    const words = normalise(message);
    if (words.length < MIN_WORDS) continue;
    checked += 1;
    const own = shingles(words);
    if (own.length === 0) continue;
    const hits = new Map();
    for (const s of own) {
      for (const id of index.get(s) ?? []) hits.set(id, (hits.get(id) ?? 0) + 1);
    }
    let worst = null;
    for (const [id, n] of hits) {
      const share = n / own.length;
      if (!worst || share > worst.share) worst = { id, share };
    }
    if (worst && worst.share >= FLAG_SHARE) {
      flagged.push({ message, source: corpusLines[worst.id], share: worst.share });
    }
  }
  return { checked, flagged };
}

function readGenerated(file) {
  if (file.endsWith(".jsonl")) {
    const out = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.kind === "sent" && event.text) out.push(String(event.text));
      } catch {
        // skip
      }
    }
    return out;
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

function corpus() {
  return [
    ...readTxtDump(path.join(CORPUS, "test-chat-kaicenat.txt")).map((r) => r.text),
    ...readExportCommentsXlsx(path.join(CORPUS, "twitch-chat-jasontheween.xlsx")).map((r) => r.text),
  ];
}

(function main() {
  const lines = corpus();
  if (flag("self-test")) {
    const distinctive = lines.find((l) => normalise(l).length >= 6) ?? "";
    const { checked, flagged } = checkMessages(
      [distinctive, "W", "LOL", "bro what was that", "he built a dirt tower again lmao", distinctive.split(" ").slice(0, 5).join(" ") + " honestly"],
      lines,
    );
    const ok = flagged.length >= 1 && flagged.some((f) => f.message === distinctive) && !flagged.some((f) => /dirt tower/.test(f.message));
    console.log(`self-test: checked ${checked}, flagged ${flagged.length}: ${ok ? "ok" : "FAIL"}`);
    for (const f of flagged) console.log(`  "${f.message}" ~ "${f.source}" (${(f.share * 100).toFixed(0)}%)`);
    process.exitCode = ok ? 0 : 1;
    return;
  }
  const file = arg("generated");
  if (!file) {
    console.error("usage: --generated <session.jsonl|messages.txt> | --self-test");
    process.exitCode = 2;
    return;
  }
  const messages = readGenerated(file);
  const { checked, flagged } = checkMessages(messages, lines);
  console.log(`${messages.length} generated messages, ${checked} long enough to check, ${flagged.length} flagged for corpus overlap`);
  for (const f of flagged) console.log(`  "${f.message}" ~ "${f.source}" (${(f.share * 100).toFixed(0)}%)`);
  process.exitCode = flagged.length === 0 ? 0 : 1;
})();

module.exports = { checkMessages };
