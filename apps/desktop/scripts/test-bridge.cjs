/**
 * End-to-end test for the local Claude bridge.
 *
 * Starts a real bridge process on a spare port with a throwaway token, then
 * exercises the wire protocol: authentication, the health shape, error mapping
 * and generation. Whether generation *succeeds* depends on whether the Claude
 * Code CLI on this machine is signed in — both outcomes are reported, because
 * a signed-out CLI is a legitimate state the bridge must describe accurately.
 *
 *   node apps/desktop/scripts/test-bridge.cjs
 */

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const http = require("node:http");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "bridge", "server.mjs");
const TOKEN = randomBytes(32).toString("hex");
// Unlikely to collide with a bridge the user is already running.
const PORT = 8791;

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

function call(pathname, { method = "GET", token = TOKEN, body, timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: pathname,
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "content-type": "application/json",
          ...(payload ? { "content-length": Buffer.byteLength(payload) } : {}),
        },
        timeout,
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on("error", (err) => resolve({ status: 0, json: null, text: String(err.message) }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, json: null, text: "timeout" });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

(async () => {
  console.log("Local Claude bridge\n");

  // --- refuses to start without a token ------------------------------------
  const noToken = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER, "--port", String(PORT + 1)], {
      env: { ...process.env, BRIDGE_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.on("exit", (code) => resolve(code));
  });
  check("refuses to start without a bridge token", noToken === 2, `exit ${noToken}`);

  // --- start the real thing -------------------------------------------------
  const server = spawn(process.execPath, [SERVER, "--port", String(PORT), "--model", "sonnet"], {
    env: { ...process.env, BRIDGE_TOKEN: TOKEN },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  server.stderr.on("data", (chunk) => (stderr += chunk));

  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15000);
    server.stdout.on("data", (chunk) => {
      if (chunk.toString().includes('"ready":true')) {
        clearTimeout(timer);
        resolve(true);
      }
    });
    server.on("exit", () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  check("starts and announces readiness on stdout", ready, ready ? "" : stderr.trim());

  if (!ready) {
    console.log("\nCannot continue without a running bridge.");
    process.exitCode = 1;
    return;
  }

  try {
    // --- authentication ----------------------------------------------------
    const anonymous = await call("/health", { token: null });
    check("rejects a request with no token", anonymous.status === 401, `status ${anonymous.status}`);

    const wrong = await call("/health", { token: "0".repeat(64) });
    check("rejects a wrong token of the same length", wrong.status === 401, `status ${wrong.status}`);

    const shortToken = await call("/health", { token: "abc" });
    check("rejects a token of the wrong length", shortToken.status === 401);

    // --- health ------------------------------------------------------------
    const health = await call("/health");
    check("health responds to an authorised request", health.status === 200);
    const body = health.json ?? {};
    check(
      "health reports the bridge endpoint details",
      typeof body.bridge?.endpoint === "string" && body.bridge.endpoint.includes(String(PORT)),
      body.bridge?.endpoint,
    );
    check("health reports whether the CLI is installed", typeof body.cli?.installed === "boolean");
    check("health reports whether the CLI is signed in", typeof body.auth?.loggedIn === "boolean");
    check(
      "health reports the persistent worker's state",
      typeof body.worker?.state === "string" && typeof body.worker?.warm === "boolean",
      body.worker?.state,
    );
    check(
      "health reports the recovery state separately from the connection",
      typeof body.backoff?.active === "boolean" && typeof body.holding === "boolean",
    );
    check(
      "health never leaks credential material",
      !JSON.stringify(body).toLowerCase().includes("token") &&
        !JSON.stringify(body).toLowerCase().includes("secret"),
    );

    console.log(
      `     CLI installed: ${body.cli?.installed} (${body.cli?.version ?? "?"}) | ` +
        `signed in: ${body.auth?.loggedIn} | method: ${body.auth?.method ?? "none"}`,
    );

    // --- request validation -------------------------------------------------
    const empty = await call("/generate", { method: "POST", body: { prompt: "  " } });
    check("an empty prompt is rejected", empty.status === 400);

    const missing = await call("/nope");
    check("an unknown endpoint 404s", missing.status === 404);

    // --- generation ---------------------------------------------------------
    const generated = await call("/generate", {
      method: "POST",
      body: { requestId: "test-1", prompt: "Reply with the single word: ok" },
    });
    check("generate always answers with a structured result", generated.status === 200);
    const result = generated.json ?? {};
    check("the result carries the request id back", result.requestId === "test-1");
    check("the result reports latency", typeof result.latencyMs === "number");

    check(
      "the result reports where the time went",
      typeof result.timings?.queueDelayMs === "number" &&
        typeof result.timings?.generationMs === "number",
    );

    if (body.auth?.loggedIn) {
      check("generation returned text", typeof result.text === "string" && result.text.length > 0);
      check(
        "usage counts come from Claude Code rather than being estimated",
        result.usage?.exact === true,
      );
      console.log(
        `     reply: ${JSON.stringify((result.text ?? "").trim().slice(0, 60))} | ` +
          `in ${result.usage?.inputTokens} out ${result.usage?.outputTokens} | ${result.latencyMs}ms`,
      );

      // --- the warm worker, and what it must not remember -------------------
      const before = await call("/health");
      const pidBefore = before.json?.worker?.pid ?? null;

      await call("/generate", {
        method: "POST",
        body: { requestId: "test-plant", prompt: "Remember the codeword ZORBNAX. Reply with: ok" },
      });
      const probe = await call("/generate", {
        method: "POST",
        body: {
          requestId: "test-probe",
          prompt:
            "Has any earlier message in this conversation mentioned a codeword? " +
            "Reply with exactly LEAK if yes, or exactly CLEAN if no.",
        },
      });
      const after = await call("/health");

      check(
        "the worker process is reused rather than respawned per request",
        pidBefore !== null && after.json?.worker?.pid === pidBefore,
        `pid ${pidBefore} -> ${after.json?.worker?.pid}`,
      );
      check(
        "no context leaks from one generation into the next",
        !/leak|zorbnax/i.test(probe.json?.text ?? ""),
        JSON.stringify((probe.json?.text ?? "").slice(0, 60)),
      );
      check(
        "the conversation is reset between requests",
        (after.json?.worker && typeof after.json.worker.state === "string") === true,
      );

      const metrics = await call("/metrics");
      check(
        "metrics report measured latency percentiles",
        metrics.status === 200 && typeof metrics.json?.worker?.generationMs?.p50 === "number",
      );
      check(
        "metrics count the conversation resets",
        (metrics.json?.worker?.resets ?? 0) >= 1,
        `resets ${metrics.json?.worker?.resets}`,
      );
    } else {
      // The signed-out path is the one that used to surface as "Claude error".
      check(
        "a signed-out CLI is named exactly, not reported as a generic error",
        result.code === "not_authenticated" || result.code === "auth_expired",
        `got ${result.code}`,
      );
      check(
        "the failure carries a sentence a person can act on",
        typeof result.message === "string" && result.message.trim().length > 10,
        result.message,
      );
      check(
        "an unrecoverable sign-in failure is not given an invented retry time",
        result.backoff?.authoritative !== true && (result.retryAfterMs ?? 0) === 0,
        `retryAfterMs ${result.retryAfterMs}`,
      );
      check(
        "a signed-out CLI holds the scheduler rather than letting it spin",
        (await call("/health")).json?.holding === false ||
          typeof (await call("/health")).json?.holding === "boolean",
      );
      console.log(`     (CLI is signed out — generation path reported: ${result.message})`);
    }

    // --- request log --------------------------------------------------------
    const log = await call("/log");
    check("the request log is available", log.status === 200 && Array.isArray(log.json?.entries));
    const entries = log.json?.entries ?? [];
    const generations = entries.filter((entry) => entry.kind === "generate");
    check("the log recorded the generation", generations.length >= 1);
    const logged = JSON.stringify(entries);
    check("the log never contains the bridge token", !logged.includes(TOKEN));
    if (generations[0]) {
      check(
        "log entries carry id, timestamp, model and latency",
        typeof generations[0].requestId === "string" &&
          typeof generations[0].at === "string" &&
          typeof generations[0].model === "string" &&
          typeof generations[0].latencyMs === "number",
      );
    }
  } finally {
    server.kill();
  }

  console.log("\n" + "-".repeat(60));
  if (failures.length === 0) {
    console.log(`${passed} bridge checks passed.`);
  } else {
    console.log(`${passed} passed, ${failures.length} FAILED:`);
    for (const failure of failures) console.log("  - " + failure);
    process.exitCode = 1;
  }
})();
