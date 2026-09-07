#!/usr/bin/env node
/**
 * Blind review export.
 *
 * Mixes real corpus messages with generated ones, shuffled and unlabelled, so
 * a person can mark each as real / generated / unsure and tag what gave it
 * away. This is the most important realism benchmark there is; a model
 * grading a model is supplemental.
 *
 *   node scripts/export-blind-review.cjs --generated <session.jsonl|messages.txt> [--count 40] [--out review]
 *   node scripts/export-blind-review.cjs --score review.review.csv
 *
 * Writes:
 *   <out>.txt          numbered messages, no labels — hand this to the reviewer
 *   <out>.review.csv   id,message,verdict,tags — the reviewer fills in the last two
 *   <out>.key.json     the answer key — keep it away from the reviewer
 *
 * Tags: too_long, too_polished, wrong_context, forced_slang, overreaction,
 * repetitive, stale, bot_like. Verdict: real | generated | unsure.
 */

const fs = require("node:fs");
const path = require("node:path");
const { readTxtDump, readExportCommentsXlsx, readSessionJsonl } = require("./analyse-corpus.cjs");

const ROOT = path.join(__dirname, "..", "..", "..");
const CORPUS = path.join(ROOT, "knowledge", "corpus");

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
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

function readReal() {
  const kai = readTxtDump(path.join(CORPUS, "test-chat-kaicenat.txt")).map((r) => r.text);
  const jason = readExportCommentsXlsx(path.join(CORPUS, "twitch-chat-jasontheween.xlsx")).map((r) => r.text);
  // Recorded sessions from the target channel are better evidence than the
  // reference corpus when they exist.
  const sessions = path.join(CORPUS, "sessions");
  const recorded = [];
  if (fs.existsSync(sessions)) {
    for (const file of fs.readdirSync(sessions)) {
      if (!file.endsWith(".jsonl")) continue;
      const { rows } = readSessionJsonl(path.join(sessions, file));
      for (const row of rows) if (!row.ours) recorded.push(row.text);
    }
  }
  return { reference: [...kai, ...jason], recorded };
}

let seed = Number(arg("seed", "7"));
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const shuffle = (list) => {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};

function score(reviewFile) {
  const keyFile = reviewFile.replace(/\.review\.csv$/, ".key.json");
  const key = JSON.parse(fs.readFileSync(keyFile, "utf8"));
  const rows = fs.readFileSync(reviewFile, "utf8").split("\n").slice(1).filter(Boolean);
  let correct = 0;
  let unsure = 0;
  let judged = 0;
  const tagCounts = {};
  const byTruth = { real: { marked_real: 0, marked_generated: 0 }, generated: { marked_real: 0, marked_generated: 0 } };
  for (const row of rows) {
    const [id, , verdict = "", tags = ""] = parseCsvRow(row);
    const truth = key[id];
    if (!truth) continue;
    const v = verdict.trim().toLowerCase();
    if (v === "unsure" || v === "") {
      unsure += 1;
      continue;
    }
    judged += 1;
    if (v === truth) correct += 1;
    byTruth[truth][`marked_${v}`] = (byTruth[truth][`marked_${v}`] ?? 0) + 1;
    for (const tag of tags.split(/[;|,]/).map((t) => t.trim()).filter(Boolean)) {
      tagCounts[`${truth}:${tag}`] = (tagCounts[`${truth}:${tag}`] ?? 0) + 1;
    }
  }
  console.log(`judged ${judged}, unsure ${unsure}, accuracy ${judged ? ((correct / judged) * 100).toFixed(0) : 0}% (50% = indistinguishable)`);
  console.log(`real messages:      marked real ${byTruth.real.marked_real}, marked generated ${byTruth.real.marked_generated}`);
  console.log(`generated messages: marked real ${byTruth.generated.marked_real}, marked generated ${byTruth.generated.marked_generated}`);
  const tags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);
  if (tags.length) {
    console.log("tags:");
    for (const [tag, n] of tags) console.log(`  ${tag}: ${n}`);
  }
}

function parseCsvRow(row) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (quoted) {
      if (ch === '"' && row[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const csv = (value) => `"${String(value).replace(/"/g, '""')}"`;

(function main() {
  const reviewFile = arg("score");
  if (reviewFile) {
    score(reviewFile);
    return;
  }
  const generatedFile = arg("generated");
  if (!generatedFile) {
    console.error("usage: --generated <session.jsonl|messages.txt> [--count N] [--out name] | --score <review.csv>");
    process.exitCode = 2;
    return;
  }
  const count = Number(arg("count", "40"));
  const out = arg("out", "blind-review");
  const generated = shuffle(readGenerated(generatedFile)).slice(0, count);
  const { reference, recorded } = readReal();
  // Prefer the target channel's own recordings for the real half.
  const realPool = recorded.length >= count ? recorded : [...recorded, ...reference];
  const real = shuffle(realPool).slice(0, generated.length);
  if (generated.length === 0) {
    console.error("no generated messages found");
    process.exitCode = 2;
    return;
  }
  const items = shuffle([
    ...generated.map((text) => ({ text, truth: "generated" })),
    ...real.map((text) => ({ text, truth: "real" })),
  ]).map((item, index) => ({ id: String(index + 1).padStart(3, "0"), ...item }));

  fs.writeFileSync(`${out}.txt`, items.map((i) => `${i.id}  ${i.text}`).join("\n") + "\n", "utf8");
  fs.writeFileSync(`${out}.review.csv`, "id,message,verdict,tags\n" + items.map((i) => `${i.id},${csv(i.text)},,`).join("\n") + "\n", "utf8");
  fs.writeFileSync(`${out}.key.json`, JSON.stringify(Object.fromEntries(items.map((i) => [i.id, i.truth])), null, 2) + "\n", "utf8");
  console.log(`wrote ${items.length} messages (${generated.length} generated, ${real.length} real from ${recorded.length >= count ? "recorded sessions" : "the reference corpus"}) to ${out}.txt / ${out}.review.csv; key in ${out}.key.json`);
})();
