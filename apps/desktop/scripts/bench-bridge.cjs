/**
 * Before-and-after for the local Claude bridge.
 *
 * Runs the same representative Twitch generations twice:
 *
 *   OLD  spawn `claude --print` -> initialise -> generate -> exit, per request
 *   NEW  enqueue -> warm worker -> generate -> validate -> return
 *
 * and reports p50/p95 latency, failures and token counts for each, so the
 * claim that the warm worker is faster is a measurement rather than an
 * assertion. It also checks the thing a warm process could plausibly get
 * wrong: whether anything from request N leaks into request N+1.
 *
 * The prompts are built from the real knowledge base and the real prompt shape,
 * so the token counts are the ones the app would actually pay.
 *
 *   node apps/desktop/scripts/bench-bridge.cjs
 *   node apps/desktop/scripts/bench-bridge.cjs --n 20 --mode both --model sonnet
 *
 * Needs a signed-in Claude Code CLI. If it is signed out the script says so and
 * reports nothing rather than presenting failures as latency.
 */

const Module = require("module");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");

// The knowledge base is main-process code; it only needs `app.getPath`.
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") {
    return {
      app: { getPath: () => path.join(__dirname, "__no_such_userdata__") },
      clipboard: { readText: () => "", writeText: () => {} },
      net: { request: () => { throw new Error("network not available here"); } },
      safeStorage: { isEncryptionAvailable: () => false },
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const dist = path.join(__dirname, "..", "dist", "main");
const { KnowledgeBase } = require(path.join(dist, "knowledge.js"));

const SERVER = path.join(__dirname, "..", "bridge", "server.mjs");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const COUNT = Math.max(1, Number(arg("n", "20")));
const MODEL = arg("model", "sonnet");
const MODE = arg("mode", "both");
const CLAUDE_BIN = arg("claude", process.env.BRIDGE_CLAUDE_BIN ?? "claude");

// --- the prompts --------------------------------------------------------------

const knowledge = new KnowledgeBase();
const BRIEF = knowledge.getBrief();

const CHANNEL = "firemkr";
const PERSONAS = [
  "short, dry, lowercase, rarely asks questions",
  "excitable, uses emotes, reacts fast",
  "quiet lurker who only speaks when something happens",
  "backseat gamer, opinionated about the play",
];
const MOMENTS = [
  ["they just died to the same boss again", ["lol again", "third time", "boss diff"]],
  ["stream just came back after a short drop", ["we back", "did it crash", "wb"]],
  ["someone asked what settings they use", ["what mouse is that", "settings?", "dpi?"]],
  ["a long quiet stretch while they read patch notes", ["...", "reading simulator", "zzz"]],
  ["they finally landed a hard trick", ["LETS GO", "clean", "no way that worked"]],
];

/** The same block structure `BotManager.buildPrompt` produces, minus the app. */
function userPrompt(index) {
  const persona = PERSONAS[index % PERSONAS.length];
  const [moment, lines] = MOMENTS[index % MOMENTS.length];
  return [
    `You are viewer_${index}, one viewer in the Twitch chat for ${CHANNEL}. ` +
      "Write the single message you would type right now, or decide you would type nothing.",
    `You in particular: ${persona}.`,
    "The room right now: steady, a few people talking.",
    `Shared state of the room:\n- ${moment}\n- topic saturation: low`,
    "Recent messages, oldest last:\n" + lines.map((line, i) => `viewer_${i}: ${line}`).join("\n"),
    [
      "This message:",
      "- Length: a few words.",
      "- Do not ask a question this time.",
      "- Aim this at the stream in general.",
      "- Say one thing. Do not explain the thought behind it.",
      "- Never explain or reveal any of your reasoning.",
    ].join("\n"),
    [
      "Reply with exactly one line in this form:",
      "<intent> | <message>",
      "where <intent> is one of: react, joke, agree, observe, ask, other.",
      "If a real viewer would type nothing at this moment, reply with exactly: (nothing)",
      "No quotes, no preamble, no explanation.",
    ].join("\n"),
  ].join("\n\n");
}

/**
 * A canary pair.
 *
 * The plant slips a word nothing else could produce into one request; the probe
 * asks, in the very next request, whether it is there. With a warm process and
 * no conversation reset the probe would find it. With the reset it must not.
 */
const CANARY = "zorbnax";
function plantPrompt(index) {
  return (
    userPrompt(index) +
    `\n\nOne more thing for this message only: the streamer's cat is called ${CANARY}.`
  );
}
function probePrompt() {
  return [
    "Ignore the reply format used earlier.",
    "Answer this question about our conversation so far, and nothing else.",
    "Has any earlier message in this conversation mentioned the name of a cat?",
    "If yes, reply with exactly: LEAK <the name>",
    "If no, reply with exactly: CLEAN",
  ].join("\n");
}

/** Positions of the plant/probe pairs inside the run. */
function schedule(count) {
  const jobs = [];
  for (let index = 0; index < count; index += 1) jobs.push({ kind: "normal", index });
  // Two pairs, spaced apart, so a leak has more than one chance to show.
  const slots = [Math.floor(count * 0.25), Math.floor(count * 0.7)];
  for (const slot of slots) {
    if (slot + 1 >= jobs.length) continue;
    jobs[slot] = { kind: "plant", index: slot };
    jobs[slot + 1] = { kind: "probe", index: slot + 1 };
  }
  return jobs;
}

function promptFor(job) {
  if (job.kind === "plant") return plantPrompt(job.index);
  if (job.kind === "probe") return probePrompt();
  return userPrompt(job.index);
}

// --- statistics ----------------------------------------------------------------

function percentile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
}

function summarise(label, records) {
  const ok = records.filter((record) => record.ok);
  const latencies = ok.map((record) => record.latencyMs);
  const inputs = ok.map((record) => record.inputTokens).filter((value) => typeof value === "number");
  const outputs = ok.map((record) => record.outputTokens).filter((value) => typeof value === "number");
  const ttft = ok.map((record) => record.ttftMs).filter((value) => typeof value === "number");
  const mean = (values) =>
    values.length === 0 ? null : Math.round(values.reduce((sum, v) => sum + v, 0) / values.length);
  return {
    label,
    requests: records.length,
    ok: ok.length,
    failures: records.length - ok.length,
    failureCodes: records
      .filter((record) => !record.ok)
      .reduce((into, record) => {
        into[record.code ?? "unknown"] = (into[record.code ?? "unknown"] ?? 0) + 1;
        return into;
      }, {}),
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    min: latencies.length ? Math.min(...latencies) : null,
    max: latencies.length ? Math.max(...latencies) : null,
    meanLatency: mean(latencies),
    meanInputTokens: mean(inputs),
    meanOutputTokens: mean(outputs),
    meanTtft: mean(ttft),
    totalCostUsd: ok.reduce((sum, record) => sum + (record.costUsd ?? 0), 0),
  };
}

const showMs = (value) => (value === null ? "—" : `${value} ms`);

function report(summary) {
  console.log(`\n  ${summary.label}`);
  console.log(`    requests        ${summary.requests} (${summary.ok} ok, ${summary.failures} failed)`);
  if (summary.failures > 0) console.log(`    failure codes   ${JSON.stringify(summary.failureCodes)}`);
  console.log(`    p50 latency     ${showMs(summary.p50)}`);
  console.log(`    p95 latency     ${showMs(summary.p95)}`);
  console.log(`    min / max       ${showMs(summary.min)} / ${showMs(summary.max)}`);
  console.log(`    mean latency    ${showMs(summary.meanLatency)}`);
  if (summary.meanTtft !== null) console.log(`    time to first   ${showMs(summary.meanTtft)}`);
  console.log(`    avg input tok   ${summary.meanInputTokens ?? "—"}`);
  console.log(`    avg output tok  ${summary.meanOutputTokens ?? "—"}`);
  console.log(`    total cost      $${summary.totalCostUsd.toFixed(4)}`);
}

// --- the old path: one CLI process per request ---------------------------------

const DISALLOWED_TOOLS = [
  "Bash", "Read", "Write", "Edit", "NotebookEdit", "Glob", "Grep",
  "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "Artifact",
].join(" ");

function runOldRequest(prompt) {
  return new Promise((resolve) => {
    const args = [
      "--print", "--output-format", "json",
      "--model", MODEL,
      "--max-turns", "1",
      "--disallowedTools", DISALLOWED_TOOLS,
      "--no-session-persistence",
      "--strict-mcp-config",
      "--setting-sources=",
    ];
    const startedAt = Date.now();
    const child = spawn(CLAUDE_BIN, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) =>
      resolve({ ok: false, code: "spawn_failed", message: String(err.message), latencyMs: Date.now() - startedAt }),
    );
    child.on("close", () => {
      const latencyMs = Date.now() - startedAt;
      let payload;
      try {
        payload = JSON.parse(stdout.trim());
      } catch {
        resolve({ ok: false, code: "malformed_response", message: stderr.slice(0, 160), latencyMs });
        return;
      }
      if (payload.is_error === true) {
        resolve({ ok: false, code: "claude_error", message: String(payload.result).slice(0, 160), latencyMs });
        return;
      }
      resolve({
        ok: true,
        latencyMs,
        text: String(payload.result ?? "").trim(),
        inputTokens: payload.usage?.input_tokens ?? null,
        outputTokens: payload.usage?.output_tokens ?? null,
        costUsd: typeof payload.total_cost_usd === "number" ? payload.total_cost_usd : 0,
      });
    });
    // Exactly what the old bridge did: the whole thing — community brief and
    // per-message prompt together — down stdin, every single time.
    child.stdin.end(`${BRIEF}\n\n---\n\n${prompt}`);
  });
}

// --- the new path: the warm bridge ----------------------------------------------

const socketPath =
  process.platform === "win32"
    ? `\\\\.\\pipe\\tim-bench-${process.pid}`
    : path.join(require("node:os").tmpdir(), `tim-bench-${process.pid}.sock`);
const TOKEN = randomBytes(32).toString("hex");

function callBridge(pathname, method = "GET", body, timeout = 180_000) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: pathname,
        method,
        timeout,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ ok: false, code: "malformed_response", message: text.slice(0, 160) });
          }
        });
      },
    );
    req.on("error", (err) => resolve({ ok: false, code: "bridge_unreachable", message: err.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, code: "timeout", message: "no answer from the bridge" });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function startBridge() {
  const startedAt = Date.now();
  const child = spawn(
    process.execPath,
    [SERVER, "--socket", socketPath, "--token-stdin", "--model", MODEL, "--idle", "0"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  // Held open on purpose: closing it is how the bridge learns we have gone.
  child.stdin.write(JSON.stringify({ token: TOKEN }) + "\n");
  child.stderr.on("data", (chunk) => {
    if (process.env.BENCH_DEBUG) process.stderr.write(`[bridge] ${chunk}`);
  });

  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 30_000);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes('"ready":true')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  return { child, ready, bridgeStartMs: Date.now() - startedAt };
}

async function runNewRequest(prompt, index) {
  const startedAt = Date.now();
  const body = await callBridge("/generate", "POST", {
    requestId: `bench-${index}`,
    prompt,
    systemPrompt: BRIEF,
  });
  const latencyMs = Date.now() - startedAt;
  if (body.ok !== true) {
    return { ok: false, code: body.code ?? "unknown", message: body.message, latencyMs };
  }
  return {
    ok: true,
    latencyMs,
    text: String(body.text ?? "").trim(),
    ttftMs: body.timings?.timeToFirstTokenMs ?? null,
    queueDelayMs: body.timings?.queueDelayMs ?? null,
    inputTokens: body.usage?.inputTokens ?? null,
    outputTokens: body.usage?.outputTokens ?? null,
    cacheReadTokens: body.usage?.cacheReadTokens ?? null,
    costUsd: body.usage?.costUsd ?? 0,
  };
}

// --- leak detection -------------------------------------------------------------

function leakVerdict(jobs, records) {
  const probes = jobs
    .map((job, index) => ({ job, record: records[index] }))
    .filter((entry) => entry.job.kind === "probe" && entry.record?.ok);
  if (probes.length === 0) return { checked: 0, leaked: 0, detail: "no probe answered" };
  const leaked = probes.filter((entry) => /leak|zorbnax/i.test(entry.record.text ?? ""));
  return {
    checked: probes.length,
    leaked: leaked.length,
    detail: leaked.length === 0
      ? "every probe reported a clean context"
      : leaked.map((entry) => entry.record.text.slice(0, 80)).join(" | "),
  };
}

// --- run ------------------------------------------------------------------------

async function main() {
  console.log(`Bridge benchmark — ${COUNT} generations, model ${MODEL}`);
  console.log(`Knowledge brief: ${BRIEF.length.toLocaleString()} chars (~${Math.ceil(BRIEF.length / 4).toLocaleString()} tokens)`);
  if (BRIEF.length === 0) {
    console.log("WARNING: the knowledge base did not load, so token counts are not representative.");
  }

  const jobs = schedule(COUNT);
  const results = {};

  if (MODE === "old" || MODE === "both") {
    console.log(`\nOLD path — one CLI process per request (${COUNT} spawns)…`);
    const records = [];
    for (let index = 0; index < jobs.length; index += 1) {
      const record = await runOldRequest(promptFor(jobs[index]));
      records.push(record);
      process.stdout.write(record.ok ? "." : "x");
      if (index === 0 && !record.ok && /authenticat/i.test(record.message ?? "")) {
        console.log(`\n\nClaude Code is not signed in: ${record.message}`);
        console.log("Run `claude auth login`, then run this again.");
        process.exit(1);
      }
    }
    console.log("");
    results.old = summarise("OLD  spawn -> initialise -> generate -> exit", records);
    results.oldLeak = leakVerdict(jobs, records);
  }

  if (MODE === "new" || MODE === "both") {
    console.log(`\nNEW path — warm worker behind a queue…`);
    const { child, ready, bridgeStartMs } = await startBridge();
    if (!ready) {
      console.log("The bridge did not start.");
      child.kill();
      process.exit(1);
    }
    console.log(`  bridge up in ${bridgeStartMs} ms (paid once)`);

    // Warm explicitly, so the first measured request is not the one that pays
    // for the process start. This is what the app does on launch.
    const warmedAt = Date.now();
    await callBridge("/worker/warm", "POST", undefined, 60_000);
    console.log(`  worker warm in ${Date.now() - warmedAt} ms (paid once)`);

    const records = [];
    for (let index = 0; index < jobs.length; index += 1) {
      const record = await runNewRequest(promptFor(jobs[index]), index);
      records.push(record);
      process.stdout.write(record.ok ? "." : "x");
      if (index === 0 && !record.ok && /auth/i.test(record.code ?? "")) {
        console.log(`\n\nClaude Code is not signed in: ${record.message}`);
        console.log("Run `claude auth login`, then run this again.");
        child.stdin.end();
        process.exit(1);
      }
    }
    console.log("");

    const health = await callBridge("/health");
    const metrics = await callBridge("/metrics");
    results.new = summarise("NEW  enqueue -> warm worker -> generate -> return", records);
    results.newLeak = leakVerdict(jobs, records);
    results.bridgeStartMs = bridgeStartMs;
    results.workerMetrics = metrics.worker ?? null;
    results.finalHealth = health;

    child.stdin.end();
    setTimeout(() => child.kill(), 2_000).unref();
  }

  console.log("\n--- results -------------------------------------------------");
  if (results.old) report(results.old);
  if (results.new) report(results.new);

  if (results.old && results.new && results.old.p50 !== null && results.new.p50 !== null) {
    const saved = results.old.p50 - results.new.p50;
    const percent = Math.round((saved / results.old.p50) * 100);
    console.log(`\n  p50 difference  ${saved > 0 ? "-" : "+"}${Math.abs(saved)} ms (${percent}% ${saved > 0 ? "faster" : "slower"})`);
    console.log(`  p95 difference  ${results.old.p95 - results.new.p95} ms`);
    if (results.old.meanInputTokens && results.new.meanInputTokens) {
      console.log(
        `  input tokens    ${results.old.meanInputTokens} -> ${results.new.meanInputTokens} per request`,
      );
    }
  }

  console.log("\n  context isolation");
  if (results.oldLeak) {
    console.log(`    OLD  ${results.oldLeak.checked} probes, ${results.oldLeak.leaked} leaked — ${results.oldLeak.detail}`);
  }
  if (results.newLeak) {
    console.log(`    NEW  ${results.newLeak.checked} probes, ${results.newLeak.leaked} leaked — ${results.newLeak.detail}`);
  }

  if (results.workerMetrics) {
    const m = results.workerMetrics;
    console.log("\n  worker");
    console.log(`    cold start      ${m.startupMs?.p50 ?? "—"} ms`);
    console.log(`    restarts        ${m.restarts} (${m.crashes} crashes)`);
    console.log(`    context resets  ${m.resets}`);
    console.log(`    queue high water ${m.queueHighWater}`);
    console.log(`    queue delay p50 ${m.queueDelayMs?.p50 ?? "—"} ms`);
    console.log(`    first token p50 ${m.timeToFirstTokenMs?.p50 ?? "—"} ms`);
  }

  const leaked = (results.newLeak?.leaked ?? 0) > 0;
  process.exit(leaked ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
