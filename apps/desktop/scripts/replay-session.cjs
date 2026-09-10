/**
 * Replays a recorded session through the new pipeline and reports the numbers
 * the acceptance targets are read from.
 *
 *   node scripts/replay-session.cjs <session.jsonl> [--mode strict|adaptive]
 *        [--min 1] [--max 2] [--accounts 9] [--start-minute 0] [--minutes 80]
 *        [--fail-rate 0] [--glue-rate 0] [--seed 1] [--tick 25] [--json out.json]
 *
 * `--tick` is the harness's resolution, not a setting the app has. Use 25 for
 * cadence measurement at a 1-2 s interval; the default 250 quantises gaps.
 *
 * Fake Twitch, fake model with modelled latency (p50 1.5 s, p95 ≈ 2.7 s, the
 * forensic baseline), virtual clock. For the real model see bench-chatter.cjs.
 */

const fs = require("node:fs");
const h = require("./lib/replay-harness.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

(async () => {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node scripts/replay-session.cjs <session.jsonl> [--mode strict|adaptive] ...");
    process.exit(2);
  }
  const mode = arg("mode", "adaptive");
  const min = Number(arg("min", "1"));
  const max = Number(arg("max", "2"));
  const accounts = Number(arg("accounts", "9"));
  const seed = Number(arg("seed", "1"));
  const random = h.seededRandom(seed);
  const recording = h.loadRecording(file, { startMinute: Number(arg("start-minute", "0")), minutes: Number(arg("minutes", "1000")) });
  const logins = Array.from({ length: accounts }, (_, i) => `ourbot${i + 1}`);
  const views = h.makeFakeViews({ recording, logins, random, failRate: Number(arg("fail-rate", "0")), glueRate: Number(arg("glue-rate", "0")), meta: recording.meta });
  const provider = h.makeFakeProvider({ random });
  const run = await h.runReplay({ recording, provider, views, logins, mode, min, max, clock: "virtual", tickMs: Number(arg("tick", "25")) });
  const summary = h.summarise({ ...run, views, provider, recording });
  summary.wallMs = run.wallMs;
  h.printSummary(summary);
  const out = arg("json", null);
  if (out) fs.writeFileSync(out, JSON.stringify(summary, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
