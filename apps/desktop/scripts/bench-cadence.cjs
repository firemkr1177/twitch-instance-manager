/**
 * Send-scheduler benchmark.
 *
 * Measures the room send clock on its own terms, with a fake Twitch that
 * always accepts and a fake model with the forensic latency curve, so the
 * numbers describe the scheduler rather than Twitch's limits or Claude's
 * response time. That separation is the point: the operator sets an interval
 * and is entitled to see it realised, and any gap that misses the band has to
 * be attributable to something nameable.
 *
 *   node scripts/bench-cadence.cjs [--min 1] [--max 2] [--accounts 24]
 *        [--fixture active|reacted|dead|both] [--tick 20] [--json out.json]
 *
 * Reported per scenario:
 *   mean / p50 / p95 successful gap, share strictly inside the configured band,
 *   starvation episodes and time, model calls per successful message.
 */

const fs = require("node:fs");
const path = require("node:path");
const h = require("./lib/replay-harness.cjs");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const FIXTURES = {
  active: "synthetic-active-room.jsonl",
  // The room that produced "Quiet — room already reacted": a crowd burst every
  // twenty seconds, saturated as soon as our accounts join in.
  reacted: "synthetic-reacted-room.jsonl",
  dead: "synthetic-dead-room.jsonl",
};

/**
 * Enough accounts that the per-account cooldown never becomes the binding
 * constraint. The cooldown is a real limit and it is measured separately; a
 * scheduler benchmark that runs into it is measuring the cooldown.
 */
function accountsFor(minSeconds, asked) {
  if (asked) return asked;
  // Each account waits roughly min * (accounts - 1); double what the cadence
  // needs so the fleet is never all cooling at once.
  return Math.max(8, Math.ceil(2 * (minSeconds + 1)) * 4);
}

async function run({ fixture, mode, min, max, accounts, tick, seed, sendMs, label }) {
  const random = h.seededRandom(seed);
  const recording = h.loadRecording(path.join(__dirname, "fixtures", FIXTURES[fixture]));
  const logins = Array.from({ length: accounts }, (_, i) => `ourbot${i + 1}`);
  const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta, sendMs });
  const provider = h.makeFakeProvider({ random });
  const replay = await h.runReplay({ recording, provider, views, logins, mode, min, max, clock: "virtual", tickMs: tick });
  const s = h.summarise({ ...replay, views, provider, recording });
  const sends = views.sends.filter((x) => x.ok);
  const gaps = [];
  for (let i = 1; i < sends.length; i += 1) gaps.push((sends[i].at - sends[i - 1].at) / 1000);
  const sorted = [...gaps].sort((a, b) => a - b);
  const q = (p) => (sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(3)) : null);
  const inBand = gaps.filter((g) => g >= min && g <= max).length;
  return {
    label,
    fixture,
    mode,
    band: `${min}-${max}s`,
    accounts,
    minutes: s.spanMinutes,
    sent: sends.length,
    sentPerMinute: s.sentPerMinute,
    meanGap: gaps.length ? Number((gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(3)) : null,
    p50: q(0.5),
    p95: q(0.95),
    p05: q(0.05),
    insideBandPct: gaps.length ? Number(((inBand / gaps.length) * 100).toFixed(1)) : null,
    belowBand: gaps.filter((g) => g < min).length,
    aboveBand: gaps.filter((g) => g > max).length,
    starvationEpisodes: s.starvation,
    starvationSeconds: Number((s.starvationMs / 1000).toFixed(2)),
    starvationWorstSeconds: Number((s.starvationMaxMs / 1000).toFixed(2)),
    modelCalls: s.modelCalls,
    callsPerSentMessage: sends.length ? Number((s.modelCalls / sends.length).toFixed(3)) : null,
    dispatchP50Ms: s.dispatchP50Ms,
    strictReroutes: s.strictReroutes,
    adaptiveSemanticHolds: s.semanticHolds,
    roomUpdatesPerMinute: s.roomUpdatesPerMinute,
    holds: s.holds,
  };
}

function print(r) {
  console.log(`\n=== ${r.label} — ${r.mode} ${r.band}, ${r.accounts} accounts, ${r.fixture} room, ${r.minutes} min ===`);
  console.log(`  sent ${r.sent} (${r.sentPerMinute}/min)`);
  console.log(`  gap  mean ${r.meanGap}s · p05 ${r.p05}s · p50 ${r.p50}s · p95 ${r.p95}s`);
  console.log(`  inside ${r.band}: ${r.insideBandPct}%  (below ${r.belowBand}, above ${r.aboveBand})`);
  console.log(`  starvation ${r.starvationEpisodes} episodes, ${r.starvationSeconds}s total, worst ${r.starvationWorstSeconds}s`);
  console.log(`  model calls ${r.modelCalls} → ${r.callsPerSentMessage} per successful message · dispatch p50 ${r.dispatchP50Ms} ms`);
  console.log(`  strict reroutes ${r.strictReroutes} · adaptive semantic holds ${r.adaptiveSemanticHolds} · room updates ${r.roomUpdatesPerMinute}/min`);
  console.log(`  holds ${JSON.stringify(r.holds)}`);
}

(async () => {
  const min = Number(arg("min", "1"));
  const max = Number(arg("max", "2"));
  const tick = Number(arg("tick", "20"));
  const accounts = accountsFor(min, Number(arg("accounts", "0")) || null);
  const which = arg("fixture", "both");
  const fixtures = which === "both" ? ["active", "reacted", "dead"] : [which];
  const results = [];

  for (const fixture of fixtures) {
    // The scheduler alone: a composer that always takes the text, quickly.
    results.push(
      await run({
        fixture,
        mode: "strict",
        min,
        max,
        accounts,
        tick,
        seed: 21,
        sendMs: () => 120,
        label: "strict, ideal composer",
      }),
    );
    // The same scheduler with a composer that behaves like the real one.
    results.push(
      await run({
        fixture,
        mode: "strict",
        min,
        max,
        accounts,
        tick,
        seed: 21,
        sendMs: () => 300 + Math.random() * 500,
        label: "strict, realistic composer",
      }),
    );
    results.push(
      await run({
        fixture,
        mode: "adaptive",
        min,
        max,
        accounts,
        tick,
        seed: 21,
        sendMs: () => 120,
        label: "adaptive, ideal composer",
      }),
    );
  }

  for (const r of results) print(r);

  console.log("\n--- summary ---");
  for (const r of results) {
    console.log(
      `${r.fixture.padEnd(7)} ${r.label.padEnd(28)} mean ${String(r.meanGap).padEnd(6)} p50 ${String(r.p50).padEnd(6)} p95 ${String(r.p95).padEnd(6)} ` +
        `in band ${String(r.insideBandPct).padStart(5)}%  starved ${r.starvationEpisodes}  calls/msg ${r.callsPerSentMessage}`,
    );
  }

  const out = arg("json", null);
  if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
