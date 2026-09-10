#!/usr/bin/env node
/**
 * Local Claude bridge.
 *
 * A small service that turns a generation request into one turn of a Claude
 * Code conversation. Two things changed from the first version of this file and
 * both matter:
 *
 *  1. It no longer spawns a CLI per request. A single `claude --print
 *     --input-format stream-json` process stays warm behind a queue (see
 *     worker.mjs), so a Twitch message costs a model call, not a model call
 *     plus a ~0.9s process launch.
 *
 *  2. Failures are classified and recovered from adaptively — an authoritative
 *     reset time when Claude gave one, exponential backoff with jitter when it
 *     did not, and different behaviour for "rate limited" than for "signed
 *     out" (see failures.mjs).
 *
 * It listens on a local IPC endpoint by default — a named pipe on Windows, a
 * Unix domain socket elsewhere — so there is no TCP port to collide with or to
 * accidentally expose. `--port` still binds 127.0.0.1 for the case where the
 * bridge is run by hand in a terminal.
 *
 * Nothing here reads cookies, copies tokens, touches a keychain or talks to a
 * private endpoint. The CLI owns its own credentials and this process never
 * sees them; `claude auth status` and `claude auth login` are the supported
 * surfaces it uses, and both are credential-free.
 *
 * Usage:
 *   node server.mjs --socket \\.\pipe\tim-bridge --token-stdin
 *   BRIDGE_TOKEN=<secret> node server.mjs --port 8787
 */

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual, randomUUID } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { Backoff, FAILURES, classifyText, describe, holdsScheduler } from "./failures.mjs";
import { WorkerPool, resolveBin } from "./worker.mjs";

// --- configuration ----------------------------------------------------------

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const SOCKET = arg("socket", process.env.BRIDGE_SOCKET ?? null);
const PORT = SOCKET ? null : Number(arg("port", process.env.BRIDGE_PORT ?? "8787"));
const CLAUDE_BIN = arg("claude", process.env.BRIDGE_CLAUDE_BIN ?? "claude");
const DEFAULT_MODEL = arg("model", process.env.BRIDGE_MODEL ?? "sonnet");
const REQUEST_TIMEOUT_MS = Number(arg("timeout", process.env.BRIDGE_TIMEOUT_MS ?? "60000"));
const QUEUE_LIMIT = Number(arg("queue", process.env.BRIDGE_QUEUE_LIMIT ?? "8"));
/** Upper bound on warm processes. One is used until requests start queueing. */
const MAX_WORKERS = Math.max(1, Number(arg("workers", process.env.BRIDGE_MAX_WORKERS ?? "3")));
const IDLE_RECYCLE_MS = Number(arg("idle", process.env.BRIDGE_IDLE_MS ?? String(30 * 60_000)));
const SYSTEM_PROMPT_FILE = arg("system-prompt-file", process.env.BRIDGE_SYSTEM_PROMPT_FILE ?? null);
const KEEP_SESSION_ENV = flag("keep-session-env") || process.env.BRIDGE_KEEP_SESSION_ENV === "1";
/** Claude Code effort level for the worker; null leaves the CLI default. */
const EFFORT = arg("effort", process.env.BRIDGE_EFFORT ?? null);
/** Drop the CLI's dynamic coding-agent system sections from every request. */
const LEAN_SYSTEM_PROMPT = flag("lean-system-prompt") || process.env.BRIDGE_LEAN_SYSTEM_PROMPT === "1";
const NO_PARTIAL = flag("no-partial-messages");

/** Bound so a long run cannot grow memory without limit. */
const LOG_LIMIT = 100;
/** How long an auth answer is trusted before it is asked for again. */
const AUTH_CACHE_MS = 30_000;

/**
 * The bridge token.
 *
 * Read from stdin when the desktop app starts us, so it never appears in the
 * process table or in any environment a sibling process can read, and never
 * touches disk. `BRIDGE_TOKEN` stays supported for a bridge someone starts by
 * hand in a terminal.
 */
async function readToken() {
  const inline = arg("token", null);
  if (inline) return inline;
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN;
  if (!flag("token-stdin")) return "";

  const reader = createInterface({ input: process.stdin });
  for await (const line of reader) {
    reader.close();
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed?.token === "string") return parsed.token;
    } catch {
      if (line.trim() !== "") return line.trim();
    }
    return "";
  }
  return "";
}

const TOKEN = await readToken();
if (!TOKEN) {
  console.error("[bridge] refusing to start without a token");
  process.exit(2);
}

let systemPrompt = null;
if (SYSTEM_PROMPT_FILE && existsSync(SYSTEM_PROMPT_FILE)) {
  systemPrompt = readFileSync(SYSTEM_PROMPT_FILE, "utf8");
}

// --- request log (metadata only) --------------------------------------------

/**
 * Recent requests, for the app's diagnostics panel.
 *
 * Prompts and responses are truncated, and nothing about authentication is ever
 * recorded — no token, no account, no session id from the credential store.
 */
const log = [];
function record(entry) {
  log.push(entry);
  if (log.length > LOG_LIMIT) log.shift();
}

const clip = (text, max = 300) =>
  typeof text === "string" && text.length > max ? text.slice(0, max) + "…" : text;

const note = (line) => {
  record({ at: new Date().toISOString(), kind: "worker", message: clip(line, 300) });
  if (process.env.BRIDGE_DEBUG) console.error(`[bridge] ${line}`);
};

// --- the warm worker ---------------------------------------------------------

const worker = new WorkerPool({
  bin: CLAUDE_BIN,
  model: DEFAULT_MODEL,
  systemPrompt,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  queueLimit: QUEUE_LIMIT,
  idleRecycleMs: IDLE_RECYCLE_MS,
  partialMessages: !NO_PARTIAL,
  keepSessionEnv: KEEP_SESSION_ENV,
  maxWorkers: MAX_WORKERS,
  effort: EFFORT,
  leanSystemPrompt: LEAN_SYSTEM_PROMPT,
  onLog: note,
});

/** Recovery state for the *backend*, as opposed to a single request. */
const backoff = new Backoff();
/** Counted so the panel can say "this has happened four times", not "it failed". */
const events = { rateLimited: 0, usageExhausted: 0, overloaded: 0, network: 0, auth: 0 };

worker.primary.on("state", (state) => note(`worker state: ${state}`));

// --- auth --------------------------------------------------------------------

/**
 * Runs a short-lived CLI command. Only used for auth status, version and the
 * login launcher — never for generation, which is what the warm worker is for.
 */
function runCli(args, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    const { command, shell } = resolveBin(CLAUDE_BIN);
    let child;
    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], shell, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: String(err?.message ?? err), spawnFailed: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish({ ok: false, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) =>
      finish({ ok: false, stdout, stderr: String(err?.message ?? err), spawnFailed: true }),
    );
    child.on("close", (code) => finish({ ok: code === 0, code, stdout, stderr }));
  });
}

let authCache = { at: 0, value: null };

/**
 * `claude auth status --json` is machine-readable and reveals no secret
 * material: whether a sign-in exists, and by which method. It is the supported
 * way to ask, and it is the only way this bridge asks.
 */
async function readAuth({ force = false } = {}) {
  if (!force && authCache.value && Date.now() - authCache.at < AUTH_CACHE_MS) {
    return authCache.value;
  }
  const result = await runCli(["auth", "status", "--json"]);
  let value;
  if (result.spawnFailed) {
    value = {
      installed: false,
      loggedIn: false,
      code: "not_installed",
      error: "Claude Code CLI was not found on this machine.",
    };
  } else {
    try {
      const parsed = JSON.parse(result.stdout.trim());
      value = {
        installed: true,
        loggedIn: parsed.loggedIn === true,
        method: parsed.authMethod && parsed.authMethod !== "none" ? parsed.authMethod : null,
        provider: parsed.apiProvider ?? null,
        code: parsed.loggedIn === true ? null : "not_authenticated",
        error: parsed.loggedIn === true ? null : "Claude Code is not signed in.",
      };
    } catch {
      const detail = clip(result.stderr || result.stdout || "could not read auth status", 200);
      value = { installed: true, loggedIn: false, code: classifyText(detail), error: detail };
    }
  }
  authCache = { at: Date.now(), value };
  return value;
}

/**
 * Launches Claude Code's own sign-in flow in a terminal the user can see.
 *
 * `claude auth login` drives a browser OAuth round trip and needs a console to
 * report back into, so the bridge opens one rather than trying to impersonate
 * it. The bridge never sees, forwards or stores anything the flow produces — it
 * just re-asks `claude auth status` afterwards.
 */
function launchLogin() {
  const { command } = resolveBin(CLAUDE_BIN);
  const quoted = command.includes(" ") ? `"${command}"` : command;
  let spawned;
  try {
    if (process.platform === "win32") {
      spawned = spawn("cmd.exe", ["/c", "start", "", "cmd.exe", "/k", quoted, "auth", "login"], {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
    } else if (process.platform === "darwin") {
      spawned = spawn("osascript", [
        "-e",
        `tell application "Terminal" to do script "${quoted} auth login"`,
        "-e",
        'tell application "Terminal" to activate',
      ], { detached: true, stdio: "ignore" });
    } else {
      const terminal = ["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"]
        .map((name) => ["/usr/bin/", "/bin/", "/usr/local/bin/"].map((dir) => dir + name))
        .flat()
        .find((path) => existsSync(path));
      if (!terminal) {
        return {
          launched: false,
          command: `${command} auth login`,
          message: "No terminal emulator was found. Run this in a terminal yourself.",
        };
      }
      spawned = spawn(terminal, ["-e", `${quoted} auth login`], { detached: true, stdio: "ignore" });
    }
    spawned.unref();
    return {
      launched: true,
      command: `${command} auth login`,
      message: "A terminal has opened. Finish signing in there, then re-check.",
    };
  } catch (err) {
    return {
      launched: false,
      command: `${command} auth login`,
      message: `Could not open a terminal: ${String(err?.message ?? err)}`,
    };
  }
}

let cliVersion = null;
async function readVersion() {
  if (cliVersion) return cliVersion;
  const result = await runCli(["--version"], { timeoutMs: 10_000 });
  if (!result.ok) return null;
  cliVersion = result.stdout.trim().split("\n")[0] ?? null;
  return cliVersion;
}

// --- generation ---------------------------------------------------------------

/**
 * One generation, with the backoff gate in front of it.
 *
 * The gate is the point: while Claude is rate limited there is no value in
 * sending a request that is certain to be refused, and every refused request
 * makes the limit worse. The caller is told when to come back instead.
 */
async function generate(payload) {
  const requestId = typeof payload.requestId === "string" ? payload.requestId : randomUUID();
  const receivedAt = Date.now();

  if (backoff.active) {
    const snapshot = backoff.snapshot();
    return {
      requestId,
      ok: false,
      code: snapshot.code ?? "rate_limited",
      message: snapshot.message ?? describe(snapshot.code ?? "rate_limited"),
      backoff: snapshot,
      retryAfterMs: snapshot.remainingMs,
      // Refused before anything was spent, so the caller can tell this apart
      // from a generation that was attempted and failed.
      skipped: true,
      latencyMs: Date.now() - receivedAt,
    };
  }

  // A changed model or system prompt is a different warm process, not a
  // different request: the system prompt is fixed at spawn so the API's prompt
  // cache can hit it on every turn.
  await reconfigure(payload);

  const result = await worker.submit(payload.prompt, {
    requestId,
    timeoutMs: Number.isFinite(payload.timeoutMs) ? payload.timeoutMs : undefined,
    keepConversation: payload.keepConversation === true,
    resetBefore: payload.resetBefore === true,
  });

  if (result.ok) {
    backoff.succeed();
  } else {
    const plan = backoff.fail(result.code, result.resetAt ?? null, result.message);
    countEvent(result.code);
    note(
      `request failed: ${result.code}` +
        (plan.waitMs > 0
          ? ` — holding ${Math.round(plan.waitMs / 1000)}s${plan.authoritative ? " (reset time from Claude)" : " (backoff)"}`
          : " — needs attention"),
    );
    result.backoff = backoff.snapshot();
    result.retryAfterMs = plan.waitMs;
    // An auth failure invalidates whatever `auth status` last told us.
    if (result.code === "not_authenticated" || result.code === "auth_expired") authCache = { at: 0, value: null };
  }

  return { requestId, latencyMs: Date.now() - receivedAt, ...result };
}

function countEvent(code) {
  if (code === "rate_limited") events.rateLimited += 1;
  else if (code === "usage_exhausted") events.usageExhausted += 1;
  else if (code === "overloaded") events.overloaded += 1;
  else if (code === "network") events.network += 1;
  else if (code === "not_authenticated" || code === "auth_expired") events.auth += 1;
}

async function reconfigure(payload) {
  const model = typeof payload.model === "string" && payload.model.trim() !== "" ? payload.model.trim() : null;
  const prompt = typeof payload.systemPrompt === "string" ? payload.systemPrompt : null;

  const modelChanged = model !== null && model !== worker.model;
  const promptChanged = prompt !== null && prompt !== worker.systemPrompt;
  if (!modelChanged && !promptChanged) return;

  if (modelChanged) worker.model = model;
  if (promptChanged) worker.systemPrompt = prompt;
  if (worker.state === "ready" || worker.state === "busy") {
    note(`restarting worker for a changed ${modelChanged ? "model" : "system prompt"}`);
    await worker.restart("configuration changed");
  }
}

// --- HTTP ---------------------------------------------------------------------

function authorised(req) {
  const header = req.headers.authorization ?? "";
  const offered = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(offered);
  const b = Buffer.from(TOKEN);
  // Length must match before timingSafeEqual, and comparing lengths first is
  // not a leak worth caring about for a local-only secret.
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(json);
}

function readBody(req, limitBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("request too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Whether the scheduler upstream should stop generating.
 *
 * Two separate reasons, and both have to be checked. One is a timed hold — a
 * rate limit or a spent allowance, which lifts by itself. The other has no
 * timer at all: a signed-out CLI or a missing one will not fix itself no matter
 * how long anybody waits, and treating "no backoff timer running" as "carry on"
 * is how a signed-out bridge ends up burning a request every fifteen seconds.
 */
function schedulerHold(auth) {
  if (auth.installed !== true || auth.loggedIn !== true) return true;
  const code = backoff.code;
  if (!code || !holdsScheduler(code)) return false;
  return backoff.active || FAILURES[code]?.retryable === false;
}

async function health() {
  const [auth, version] = await Promise.all([readAuth(), readVersion()]);
  const workerHealth = worker.health();
  return {
    ok: auth.installed === true && auth.loggedIn === true && !backoff.active,
    bridge: {
      version: 2,
      pid: process.pid,
      transport: SOCKET ? "ipc" : "tcp",
      endpoint: SOCKET ?? `http://127.0.0.1:${PORT}`,
      model: worker.model,
      effort: EFFORT,
      leanSystemPrompt: LEAN_SYSTEM_PROMPT,
      maxWorkers: MAX_WORKERS,
    },
    cli: { installed: auth.installed === true, version: version ?? workerHealth.cliVersion },
    auth: {
      loggedIn: auth.loggedIn === true,
      method: auth.method ?? null,
      provider: auth.provider ?? null,
      code: auth.code ?? null,
      error: auth.error ?? null,
    },
    worker: workerHealth,
    backoff: backoff.snapshot(),
    // The scheduler upstream reads this rather than guessing from an error
    // string: it is the bridge's own answer to "should you keep asking?".
    holding: schedulerHold(auth),
    events: { ...events },
  };
}

const server = createServer(async (req, res) => {
  // Belt and braces. An IPC endpoint has no remote address at all; a TCP one is
  // bound to loopback, and anything that somehow arrives from elsewhere is
  // refused outright.
  if (!SOCKET) {
    const remote = req.socket.remoteAddress ?? "";
    const isLocal = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    if (!isLocal) {
      send(res, 403, { error: "forbidden", message: "The bridge only serves localhost." });
      return;
    }
  }

  if (!authorised(req)) {
    send(res, 401, { error: "unauthorized", message: "Missing or invalid bridge token." });
    return;
  }

  const url = new URL(req.url ?? "/", "http://bridge.local");

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      send(res, 200, await health());
      return;
    }

    if (req.method === "GET" && url.pathname === "/metrics") {
      send(res, 200, {
        worker: worker.snapshot(),
        events: { ...events },
        backoff: backoff.snapshot(),
        uptimeMs: Math.round(process.uptime() * 1000),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/metrics/reset") {
      worker.resetMetrics();
      send(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/log") {
      send(res, 200, { entries: log });
      return;
    }

    if (req.method === "GET" && url.pathname === "/auth/status") {
      send(res, 200, await readAuth({ force: url.searchParams.get("force") === "1" }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/auth/login") {
      const outcome = launchLogin();
      authCache = { at: 0, value: null };
      send(res, 200, outcome);
      return;
    }

    if (req.method === "POST" && url.pathname === "/worker/restart") {
      backoff.reset();
      authCache = { at: 0, value: null };
      await worker.restart("requested");
      send(res, 200, await health());
      return;
    }

    if (req.method === "POST" && url.pathname === "/worker/warm") {
      // Pays the cold start now, off the critical path of the first message.
      const started = await worker.start();
      send(res, 200, { ok: started, worker: worker.health() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/generate") {
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (err) {
        send(res, 400, { error: "bad_request", message: String(err?.message ?? err) });
        return;
      }

      const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
      if (!prompt.trim()) {
        send(res, 400, { error: "bad_request", message: "prompt is required" });
        return;
      }

      const at = new Date().toISOString();
      const outcome = await generate(payload);

      record({
        kind: "generate",
        requestId: outcome.requestId,
        at,
        model: worker.model,
        promptChars: prompt.length,
        promptPreview: clip(prompt.slice(-200), 200),
        responsePreview: outcome.text ? clip(outcome.text, 200) : null,
        error: outcome.ok ? null : outcome.code,
        message: outcome.ok ? null : clip(outcome.message, 200),
        latencyMs: outcome.timings?.totalMs ?? 0,
        timings: outcome.timings ?? null,
        usage: outcome.usage ?? null,
      });

      send(res, 200, outcome);
      return;
    }

    send(res, 404, { error: "not_found", message: "No such endpoint." });
  } catch (err) {
    send(res, 500, { error: "bridge_error", message: String(err?.message ?? err) });
  }
});

server.on("error", (err) => {
  const busy = err.code === "EADDRINUSE";
  console.error(`[bridge] ${busy ? "endpoint already in use" : err.message}`);
  process.exit(busy ? 3 : 1);
});

// A stale Unix socket file outlives a crash and would block the next start.
if (SOCKET && process.platform !== "win32" && existsSync(SOCKET)) {
  try {
    unlinkSync(SOCKET);
  } catch {
    // listen() will report it properly.
  }
}

const listenTarget = SOCKET ?? { port: PORT, host: "127.0.0.1" };
server.listen(listenTarget, () => {
  // The parent process waits for this line before reporting "connected".
  console.log(
    JSON.stringify({
      ready: true,
      transport: SOCKET ? "ipc" : "tcp",
      endpoint: SOCKET ?? `http://127.0.0.1:${PORT}`,
      pid: process.pid,
    }),
  );
  // Warm the worker immediately so the first Twitch message does not pay for
  // the process start. Failures here are reported by /health, not fatal.
  void worker.start();
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await worker.stop("bridge shutting down");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// When the desktop app started us it holds our stdin open; losing it means the
// app is gone, and leaving an orphaned Claude process behind would be a leak
// nobody can see. A bridge started by hand in a terminal is left alone.
if (flag("token-stdin")) {
  process.stdin.on("close", () => void shutdown());
  process.stdin.on("end", () => void shutdown());
}
