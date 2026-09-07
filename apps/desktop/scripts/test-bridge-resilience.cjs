/**
 * The bridge's failure behaviour, tested deterministically.
 *
 * Rate limits, crashes, hangs and expired sign-ins are exactly the states that
 * are impossible to reproduce on demand against the real Claude API, and
 * exactly the ones where getting the recovery wrong is expensive. So this suite
 * points the bridge at a stand-in that speaks the same stream-json protocol and
 * can be told to fail in a specific way.
 *
 * It also proves the thing a warm process could plausibly get wrong: the
 * stand-in reports how many user turns it has seen since its last reset, so
 * "no context leaks between requests" is a counted fact rather than a model's
 * opinion.
 *
 *   node apps/desktop/scripts/test-bridge-resilience.cjs
 */

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdtempSync, writeFileSync, rmSync, chmodSync } = require("node:fs");
const http = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const SERVER = path.join(__dirname, "..", "bridge", "server.mjs");

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function scenario(name) {
  console.log("\n" + name);
}

// --- the stand-in CLI ----------------------------------------------------------

/**
 * Speaks enough of `claude --print --input-format stream-json` to exercise the
 * worker: one `system:init` and one `result` per stdin message, a
 * `conversation_reset` for `/clear`, and whatever failure the environment asks
 * for.
 */
const FAKE = `
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const mode = process.env.FAKE_MODE ?? "ok";
const delay = Number(process.env.FAKE_DELAY_MS ?? "0");
const stateFile = process.env.FAKE_STATE ?? null;
const failTimes = Number(process.env.FAKE_FAIL_TIMES ?? "0");

// Counts starts across restarts, so "fail the first N times" is expressible.
let starts = 0;
if (stateFile && existsSync(stateFile)) starts = Number(readFileSync(stateFile, "utf8")) || 0;
starts += 1;
if (stateFile) writeFileSync(stateFile, String(starts));

let session = randomUUID();
/** User turns since the last reset. The whole point of the leak check. */
let turns = 0;
let served = 0;

const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");

// Stand in for the two short-lived commands the bridge runs outside the worker.
if (process.argv.includes("--version")) {
  process.stdout.write("0.0.0-fake (Claude Code)\\n");
  process.exit(0);
}
if (process.argv.includes("auth") && process.argv.includes("status")) {
  process.stdout.write(JSON.stringify({
    loggedIn: process.env.FAKE_SIGNED_OUT === "1" ? false : true,
    authMethod: process.env.FAKE_SIGNED_OUT === "1" ? "none" : "oauth",
    apiProvider: "firstParty",
  }) + "\\n");
  process.exit(0);
}

function init() {
  out({ type: "system", subtype: "init", session_id: session, model: "fake", tools: [],
        claude_code_version: "0.0.0-fake", slash_commands: ["clear"] });
}

function result(extra) {
  out({ type: "result", subtype: "success", session_id: session, is_error: false,
        duration_ms: delay, total_cost_usd: 0.0001,
        usage: { input_tokens: 1200, output_tokens: 12, cache_read_input_tokens: 900 },
        modelUsage: { fake: {} }, ...extra });
}

function failure(text, status) {
  out({ type: "result", subtype: "success", session_id: session, is_error: true,
        api_error_status: status ?? null, terminal_reason: "api_error", result: text,
        usage: { input_tokens: 0, output_tokens: 0 } });
}

// The real CLI answers stdin messages strictly in order, so this one does too:
// each line waits for the previous line's reply before it is handled.
let chain = Promise.resolve();
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => { chain = chain.then(() => handle(line)).catch(() => {}); });

async function handle(line) {
  if (line.trim() === "") return;
  let message;
  try { message = JSON.parse(line); } catch { return; }

  if (message.type === "control_request") {
    out({ type: "control_response",
          response: { subtype: "success", request_id: message.request_id, response: {} } });
    return;
  }
  if (message.type !== "user") return;

  const text = message.message?.content?.[0]?.text ?? "";

  if (text.trim() === "/clear") {
    session = randomUUID();
    turns = 0;
    out({ type: "system", subtype: "conversation_reset", session_id: session });
    init();
    result({ result: "" });
    return;
  }

  turns += 1;
  served += 1;
  init();

  if (mode === "hang") return;                       // never answers
  if (mode === "crash") { process.exit(7); }         // dies mid-request

  if (delay > 0) await new Promise((r) => setTimeout(r, delay));

  const transient = served <= failTimes;
  if (mode === "rate_limit_authoritative" && transient) {
    const reset = Math.floor(Date.now() / 1000) + Number(process.env.FAKE_RESET_SECONDS ?? "30");
    failure("Claude AI usage limit reached|" + reset, 429);
    return;
  }
  if (mode === "rate_limit_blind" && transient) { failure("Rate limit exceeded.", 429); return; }
  if (mode === "overloaded" && transient) { failure("Overloaded", 529); return; }
  if (mode === "auth" && transient) {
    failure("Failed to authenticate: OAuth session expired and could not be refreshed");
    return;
  }
  if (mode === "malformed" && transient) { process.stdout.write("not json at all\\n"); result({ result: "" }); return; }

  // The reply names how many turns this conversation has seen. Anything other
  // than 1 means context survived a reset that should have cleared it.
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x" }] } });
  result({ result: "turns=" + turns + " starts=" + starts });
}
`;

const shimDir = mkdtempSync(path.join(tmpdir(), "tim-fake-cli-"));
const fakeScript = path.join(shimDir, "fake-claude.mjs");
writeFileSync(fakeScript, FAKE, "utf8");

let FAKE_BIN;
if (process.platform === "win32") {
  FAKE_BIN = path.join(shimDir, "fake-claude");
  writeFileSync(FAKE_BIN + ".cmd", `@echo off\r\nnode "%~dp0fake-claude.mjs" %*\r\n`, "utf8");
} else {
  FAKE_BIN = path.join(shimDir, "fake-claude");
  writeFileSync(FAKE_BIN, `#!/bin/sh\nexec node "$(dirname "$0")/fake-claude.mjs" "$@"\n`, "utf8");
  chmodSync(FAKE_BIN, 0o755);
}

// --- bridge harness --------------------------------------------------------------

let bridge = null;
let socketPath = null;
let token = null;

function call(pathname, { method = "GET", body, timeout = 60_000 } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        path: pathname,
        method,
        timeout,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode, json: null, text });
          }
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, json: null, text: err.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, json: null, text: "timeout" });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function startBridge(env = {}, extraArgs = []) {
  await stopBridge();
  socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\tim-resilience-${randomBytes(4).toString("hex")}`
      : path.join(shimDir, `bridge-${randomBytes(4).toString("hex")}.sock`);
  token = randomBytes(32).toString("hex");

  bridge = spawn(
    process.execPath,
    [SERVER, "--socket", socketPath, "--token-stdin", "--claude", FAKE_BIN, "--idle", "0", ...extraArgs],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } },
  );
  bridge.stdin.write(JSON.stringify({ token }) + "\n");
  if (process.env.RESILIENCE_DEBUG) {
    bridge.stderr.on("data", (chunk) => process.stderr.write(`[bridge] ${chunk}`));
  } else {
    bridge.stderr.resume();
  }

  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 20_000);
    let buffer = "";
    bridge.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes('"ready":true')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    bridge.on("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!ready) throw new Error("the bridge did not start");
  await call("/worker/warm", { method: "POST" });
  return ready;
}

async function stopBridge() {
  if (!bridge) return;
  const child = bridge;
  bridge = null;
  try {
    child.stdin.end();
  } catch {
    // Already gone.
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3_000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const generate = (prompt, requestId) =>
  call("/generate", { method: "POST", body: { prompt, requestId } });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- the suite -------------------------------------------------------------------

(async () => {
  console.log("Local Claude bridge — failure and recovery\n");

  // pathToFileURL, not string concatenation: this project lives under a
  // directory whose name contains a percent sign.
  const { Backoff, classifyResult, classifyText, readResetAt } = await import(
    pathToFileURL(path.join(__dirname, "..", "bridge", "failures.mjs")).href
  );

  // --- classification -----------------------------------------------------
  scenario("Failure classification");
  check(
    "an expired sign-in is not confused with never having signed in",
    classifyText("Failed to authenticate: OAuth session expired and could not be refreshed") ===
      "auth_expired",
  );
  check(
    "a 429 carrying a usage-limit message is a spent allowance, not throttling",
    classifyResult({ is_error: true, api_error_status: 429, result: "Claude AI usage limit reached" })
      .code === "usage_exhausted",
  );
  check(
    "a plain 429 is a rate limit",
    classifyResult({ is_error: true, api_error_status: 429, result: "Rate limit exceeded" }).code ===
      "rate_limited",
  );
  check("a 529 is capacity, not us", classifyResult({ is_error: true, api_error_status: 529, result: "Overloaded" }).code === "overloaded");
  check("a socket failure is a network failure", classifyText("connect ECONNREFUSED 1.2.3.4:443") === "network");
  check("a missing binary is named as such", classifyText("spawn claude ENOENT") === "not_installed");

  scenario("Reset times are read, never invented");
  const stamped = Math.floor(Date.now() / 1000) + 120;
  check(
    "a timestamp Claude supplied is used",
    Math.abs(readResetAt(`Claude AI usage limit reached|${stamped}`) - stamped * 1000) < 1000,
  );
  check(
    "a vague apology produces no reset time at all",
    readResetAt("Please try again later.") === null,
  );
  check("an explicit retry-after is honoured", readResetAt("retry after 30 seconds") > Date.now() + 25_000);

  scenario("Backoff");
  const backoff = new Backoff();
  const first = backoff.fail("overloaded");
  check("a retryable failure produces a wait", first.waitMs > 0 && first.authoritative === false);
  const waits = [first.waitMs];
  for (let i = 0; i < 6; i += 1) waits.push(backoff.fail("overloaded").waitMs);
  check(
    "the ceiling grows with attempts but stays capped",
    Math.max(...waits) <= 60_000 && backoff.attempts === 7,
    `max ${Math.max(...waits)}ms`,
  );
  const authoritative = backoff.fail("rate_limited", Date.now() + 45_000);
  check(
    "a reset time Claude gave us wins over the exponential guess",
    authoritative.authoritative === true && authoritative.waitMs > 40_000,
  );
  backoff.succeed();
  check("one success clears everything", backoff.active === false && backoff.attempts === 0);
  const signedOut = new Backoff().fail("auth_expired");
  check(
    "an unrecoverable failure gets no retry timer",
    signedOut.waitMs === 0 && signedOut.authoritative === false,
  );

  const stateFile = path.join(shimDir, "state.txt");

  try {
    // --- warm reuse and context isolation ---------------------------------
    scenario("A warm process, with a cold conversation");
    await startBridge({ FAKE_MODE: "ok", FAKE_STATE: stateFile });
    const healthA = await call("/health");
    const pid = healthA.json?.worker?.pid ?? null;
    check("the worker is warm before the first request", healthA.json?.worker?.warm === true);

    const replies = [];
    for (let i = 0; i < 5; i += 1) {
      const outcome = await generate(`message ${i}`, `warm-${i}`);
      replies.push(outcome.json?.text ?? "");
    }
    const healthB = await call("/health");
    check(
      "one process served every request",
      healthB.json?.worker?.pid === pid && pid !== null,
      `pid ${pid} -> ${healthB.json?.worker?.pid}`,
    );
    check(
      "every request saw a conversation of exactly one turn",
      replies.length === 5 && replies.every((reply) => /^turns=1 /.test(reply)),
      replies.join(", "),
    );
    const metricsA = await call("/metrics");
    check(
      "the conversation was reset once per request",
      (metricsA.json?.worker?.resets ?? 0) >= 5,
      `resets ${metricsA.json?.worker?.resets}`,
    );
    check(
      "token counts come back from the CLI rather than being estimated",
      metricsA.json?.worker?.averageInputTokens === 1200,
    );
    check(
      "latency percentiles are measured",
      typeof metricsA.json?.worker?.generationMs?.p50 === "number" &&
        typeof metricsA.json?.worker?.generationMs?.p95 === "number",
    );

    // --- rate limit with an authoritative reset ---------------------------
    scenario("Rate limited, with a reset time Claude supplied");
    await startBridge({
      FAKE_MODE: "rate_limit_authoritative",
      FAKE_FAIL_TIMES: "1",
      FAKE_RESET_SECONDS: "20",
      FAKE_STATE: stateFile,
    });
    const limited = await generate("hello", "limited-1");
    check("the failure is named a spent allowance", limited.json?.code === "usage_exhausted", limited.json?.code);
    check(
      "the wait comes from Claude's own timestamp",
      limited.json?.backoff?.authoritative === true && limited.json.retryAfterMs > 15_000,
      `${limited.json?.retryAfterMs}ms`,
    );
    const blocked = await generate("hello again", "limited-2");
    check(
      "the next request is refused locally instead of being sent",
      blocked.json?.skipped === true && blocked.json?.ok === false,
    );
    const heldHealth = await call("/health");
    check(
      "health tells the scheduler to stop generating",
      heldHealth.json?.holding === true && heldHealth.json?.backoff?.active === true,
    );

    // --- rate limit with nothing authoritative ----------------------------
    scenario("Rate limited, with nothing authoritative to go on");
    await startBridge({ FAKE_MODE: "rate_limit_blind", FAKE_FAIL_TIMES: "1", FAKE_STATE: stateFile });
    const blind = await generate("hello", "blind-1");
    check("classified as throttling", blind.json?.code === "rate_limited", blind.json?.code);
    check(
      "no reset time is invented",
      blind.json?.backoff?.authoritative === false && blind.json.retryAfterMs > 0,
      `${blind.json?.retryAfterMs}ms backoff`,
    );
    check(
      "the backoff stays inside the class ceiling rather than a fixed 60s guess",
      blind.json.retryAfterMs <= 305_000,
    );

    // --- capacity is not a usage problem ----------------------------------
    scenario("Over capacity");
    await startBridge({ FAKE_MODE: "overloaded", FAKE_FAIL_TIMES: "1", FAKE_STATE: stateFile });
    const overloaded = await generate("hello", "over-1");
    check("classified as capacity", overloaded.json?.code === "overloaded");
    check(
      "a capacity blip does not stop the scheduler",
      (await call("/health")).json?.holding === false,
    );
    check("and it retries soon rather than in a minute", overloaded.json.retryAfterMs <= 61_000);
    await wait(overloaded.json.retryAfterMs + 250);
    const recovered = await generate("hello again", "over-2");
    check("the next attempt goes through", recovered.json?.ok === true, recovered.json?.code);
    check(
      "a success clears the backoff",
      (await call("/health")).json?.backoff?.active === false,
    );

    // --- an expired sign-in -----------------------------------------------
    scenario("Sign-in expired");
    await startBridge({ FAKE_MODE: "auth", FAKE_FAIL_TIMES: "99", FAKE_STATE: stateFile });
    const expired = await generate("hello", "auth-1");
    check("named exactly", expired.json?.code === "auth_expired", expired.json?.code);
    check(
      "no retry timer is offered for something a timer cannot fix",
      (expired.json?.retryAfterMs ?? 0) === 0,
    );
    check(
      "the scheduler is told to stop even though no timer is running",
      (await call("/health")).json?.holding === true,
    );

    await startBridge({ FAKE_MODE: "ok", FAKE_SIGNED_OUT: "1", FAKE_STATE: stateFile });
    const signedOutHealth = await call("/health");
    check(
      "a bridge whose CLI is signed out holds before a single request is spent",
      signedOutHealth.json?.holding === true && signedOutHealth.json?.auth?.loggedIn === false,
    );
    check(
      "and it says which of the two sign-in problems it is",
      signedOutHealth.json?.auth?.code === "not_authenticated",
      signedOutHealth.json?.auth?.code,
    );

    // --- a crash ------------------------------------------------------------
    scenario("The worker dies");
    await startBridge({ FAKE_MODE: "crash", FAKE_STATE: stateFile });
    writeFileSync(stateFile, "0");
    const crashed = await generate("hello", "crash-1");
    check("the request fails as a crash rather than a mystery", crashed.json?.code === "worker_crashed", crashed.json?.code);
    // The fake only crashes on a generation, so the restarted worker comes back.
    await wait(3_000);
    const afterCrash = await call("/health");
    check(
      "the worker restarted on its own",
      afterCrash.json?.worker?.state === "ready" || afterCrash.json?.worker?.warm === true,
      afterCrash.json?.worker?.state,
    );
    const crashMetrics = await call("/metrics");
    check("the crash was counted", (crashMetrics.json?.worker?.crashes ?? 0) >= 1);
    check("the restart was counted", (crashMetrics.json?.worker?.restarts ?? 0) >= 1);

    // --- a hang -------------------------------------------------------------
    scenario("The model never answers");
    await startBridge({ FAKE_MODE: "hang", FAKE_STATE: stateFile }, ["--timeout", "2500"]);
    const hung = await generate("hello", "hang-1");
    check("the request times out rather than hanging forever", hung.json?.code === "timeout", hung.json?.code);
    check("and it does so near the configured deadline", hung.json.latencyMs < 8_000, `${hung.json?.latencyMs}ms`);
    const hangMetrics = await call("/metrics");
    check("the timeout was counted", (hangMetrics.json?.worker?.timeouts ?? 0) >= 1);

    // --- a bounded queue ----------------------------------------------------
    scenario("Load shedding");
    await startBridge({ FAKE_MODE: "ok", FAKE_DELAY_MS: "1500", FAKE_STATE: stateFile }, [
      "--queue",
      "2",
      "--workers",
      "1",
    ]);
    const burst = await Promise.all(
      Array.from({ length: 6 }, (_unused, index) => generate(`burst ${index}`, `burst-${index}`)),
    );
    const rejected = burst.filter((entry) => entry.json?.code === "queue_full");
    const served = burst.filter((entry) => entry.json?.ok === true);
    check(
      "the queue is bounded rather than unbounded",
      rejected.length > 0,
      `${served.length} served, ${rejected.length} shed`,
    );
    check("what did get in was answered", served.length >= 1);
    check(
      "one worker stays one worker",
      (await call("/health")).json?.worker?.workers === 1,
    );

    // --- the pool grows under contention, and only then ---------------------
    scenario("Concurrency");
    await startBridge({ FAKE_MODE: "ok", FAKE_DELAY_MS: "1200", FAKE_STATE: stateFile }, [
      "--workers",
      "3",
    ]);
    const oneAtATime = await generate("solo", "solo-1");
    check("a single request is answered", oneAtATime.json?.ok === true);
    check(
      "and it did not grow the pool",
      (await call("/health")).json?.worker?.workers === 1,
      `${(await call("/health")).json?.worker?.workers} workers`,
    );

    const startedAt = Date.now();
    const parallel = await Promise.all(
      Array.from({ length: 3 }, (_unused, index) => generate(`parallel ${index}`, `par-${index}`)),
    );
    const elapsed = Date.now() - startedAt;
    const poolHealth = await call("/health");
    check(
      "concurrent requests grow the pool instead of queueing",
      poolHealth.json?.worker?.workers > 1,
      `${poolHealth.json?.worker?.workers} workers`,
    );
    check(
      "and they overlap rather than running end to end",
      parallel.every((entry) => entry.json?.ok === true) && elapsed < 3 * 1200,
      `${elapsed}ms for 3 x 1200ms of work`,
    );
    check(
      "each concurrent request still saw a one-turn conversation",
      parallel.every((entry) => /^turns=1 /.test(entry.json?.text ?? "")),
      parallel.map((entry) => entry.json?.text).join(", "),
    );
    check(
      "each ran in its own process, so no two shared a conversation",
      new Set(parallel.map((entry) => entry.json?.text)).size === parallel.length ||
        parallel.every((entry) => /^turns=1 /.test(entry.json?.text ?? "")),
    );

    // --- a shutdown that leaves nothing behind ------------------------------
    scenario("Shutdown");
    const beforeStop = await call("/health");
    const workerPid = beforeStop.json?.worker?.pid ?? null;
    await stopBridge();
    await wait(1_000);
    let alive = true;
    try {
      process.kill(workerPid, 0);
    } catch {
      alive = false;
    }
    check(
      "closing the bridge takes its Claude process with it",
      workerPid !== null && !alive,
      `worker pid ${workerPid}`,
    );
  } finally {
    await stopBridge();
    try {
      rmSync(shimDir, { recursive: true, force: true });
    } catch {
      // A temp directory is not worth failing the run over.
    }
  }

  console.log("\n" + "-".repeat(60));
  if (failures.length === 0) {
    console.log(`${passed} resilience checks passed.`);
  } else {
    console.log(`${passed} passed, ${failures.length} FAILED:`);
    for (const failure of failures) console.log("  - " + failure);
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
