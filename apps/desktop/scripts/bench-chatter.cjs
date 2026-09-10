/**
 * Real-model benchmark: replays a segment of a recording through the new
 * pipeline with the real Claude Code worker, in real time, and reports yield,
 * tokens, latency and realism proxies per configuration.
 *
 *   node scripts/bench-chatter.cjs <session.jsonl> --minutes 3 --start-minute 20
 *        [--configs low+lean,low,default+lean,default] [--mode strict] [--min 1] [--max 2]
 *        [--out bench.json]
 *
 * Costs real API calls: roughly one call per five sends. Needs a signed-in CLI.
 */

const fs = require("node:fs");
const path = require("node:path");
const h = require("./lib/replay-harness.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const CONFIGS = {
  "low+lean": { effort: "low", lean: true },
  low: { effort: "low", lean: false },
  "default+lean": { effort: null, lean: true },
  default: { effort: null, lean: false },
  "medium+lean": { effort: "medium", lean: true },
};

function realism(calls, sends) {
  const texts = sends.map((s) => s.text);
  const words = texts.map((t) => t.trim().split(/\s+/).length);
  const pct = (k) => (texts.length ? Number(((k / texts.length) * 100).toFixed(1)) : 0);
  const declined = calls.reduce((a, c) => a + ((c.text ?? "").match(/\(nothing\)/g) ?? []).length, 0);
  const jsonFailures = calls.filter((c) => c.ok && !/"candidates"/.test(c.text ?? "")).length;
  return {
    sent: texts.length,
    oneWord: pct(words.filter((w) => w === 1).length),
    leThree: pct(words.filter((w) => w <= 3).length),
    geEight: pct(words.filter((w) => w >= 8).length),
    caps: pct(texts.filter((t) => /[A-Za-z]/.test(t) && t.replace(/[^A-Za-z]/g, "") === t.replace(/[^A-Za-z]/g, "").toUpperCase()).length),
    question: pct(texts.filter((t) => /\?/.test(t)).length),
    emoji: pct(texts.filter((t) => /\p{Extended_Pictographic}/u.test(t)).length),
    distinctShare: texts.length ? Number((new Set(texts.map((t) => t.toLowerCase())).size / texts.length).toFixed(2)) : null,
    declined,
    jsonFailures,
    samples: texts.slice(0, 12),
  };
}

(async () => {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/bench-chatter.cjs <session.jsonl> --minutes 3 --configs low+lean,default");
    process.exit(2);
  }
  const minutes = Number(arg("minutes", "3"));
  const startMinute = Number(arg("start-minute", "0"));
  const mode = arg("mode", "strict");
  const min = Number(arg("min", "1"));
  const max = Number(arg("max", "2"));
  const accounts = Number(arg("accounts", "6"));
  const names = arg("configs", "low+lean,default").split(",").map((s) => s.trim()).filter(Boolean);
  const kb = new h.KnowledgeBase();
  const recording = h.loadRecording(file, { startMinute, minutes });
  kb.setChannel(recording.channel);
  const system = kb.getSystemPrompt();
  console.log(`system prompt ${system.length} chars (~${Math.ceil(system.length / 4)} est tokens); segment ${recording.lines.length} real lines over ${minutes} min from minute ${startMinute}`);
  const results = {};
  for (const name of names) {
    const config = CONFIGS[name];
    if (!config) {
      console.error(`unknown config ${name}`);
      continue;
    }
    console.log(`\n=== ${name} (effort ${config.effort ?? "default"}, lean ${config.lean}) ===`);
    const random = h.seededRandom(11);
    const logins = Array.from({ length: accounts }, (_, i) => `ourbot${i + 1}`);
    const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta });
    const provider = await h.makeBridgeProvider({ system, effort: config.effort, lean: config.lean, log: (l) => console.error(l) });
    try {
      const run = await h.runReplay({ recording, provider, views, logins, mode, min, max, clock: "real" });
      const summary = h.summarise({ ...run, views, provider, recording });
      const model = provider.calls.find((c) => c.model)?.model ?? null;
      const perCall = provider.calls.filter((c) => c.ok);
      const avg = (f) => (perCall.length ? Math.round(perCall.reduce((a, c) => a + f(c), 0) / perCall.length) : null);
      summary.model = model;
      summary.perCall = {
        input: avg((c) => c.tokens.input),
        cacheWrite: avg((c) => c.tokens.cacheWrite),
        cacheRead: avg((c) => c.tokens.cacheRead),
        output: avg((c) => c.tokens.output),
        prompt: avg((c) => c.tokens.input + c.tokens.cacheWrite + c.tokens.cacheRead),
        costUsd: perCall.length ? Number((perCall.reduce((a, c) => a + (c.tokens.costUsd ?? 0), 0) / perCall.length).toFixed(5)) : null,
        latencyMs: avg((c) => c.latency),
      };
      summary.realismProxy = realism(provider.calls, views.sends.filter((s) => s.ok));
      summary.firstPrompt = provider.calls[0]?.prompt ?? null;
      summary.firstReply = provider.calls[0]?.text ?? null;
      h.printSummary(summary);
      console.log(`  model ${model} · per call ${JSON.stringify(summary.perCall)}`);
      console.log(`  realism ${JSON.stringify(summary.realismProxy)}`);
      results[name] = summary;
    } finally {
      await provider.stop();
    }
  }
  const out = arg("out", null);
  if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
