/**
 * A Claude Code process that stays warm.
 *
 * The old bridge paid a full CLI cold start — process spawn, config load,
 * system-prompt assembly, first API handshake — on every single Twitch message.
 * Measured on this machine that is roughly 0.9s of pure overhead before a
 * single token is generated, repeated forever.
 *
 * Claude Code has a supported way out of that: `--print` combined with
 * `--input-format stream-json` keeps one process alive reading newline-delimited
 * user messages from stdin and emitting one `result` envelope per turn. This
 * class owns that process.
 *
 * The important distinction — and the reason this is not just "keep the pipe
 * open" — is that a warm *process* is not the same thing as a growing
 * *conversation*. Left alone, every message in a streaming session appends to
 * the same context, so message #200 would carry 199 predecessors and cost more
 * than the first. So after each generation the worker sends `/clear`, which the
 * CLI answers with a `conversation_reset` event and a fresh session id. The
 * process stays hot; the context goes back to empty. Each Twitch generation
 * therefore sees exactly the compact prompt the app built for it, and nothing
 * from the chatter before it.
 *
 * Nothing here reads, copies or stores Claude's credentials. The CLI signs
 * itself in and this process only ever talks to it over stdin and stdout.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { FAILURES, classifyResult, classifyText, describe } from "./failures.mjs";

/** How long to wait for the first `system:init` before calling the spawn dead. */
const READY_TIMEOUT_MS = 45_000;
/** Grace after an interrupt before the process is killed outright. */
const INTERRUPT_GRACE_MS = 3_000;
/** Consecutive crashes after which the worker stops trying by itself. */
const MAX_CONSECUTIVE_RESTARTS = 5;

/**
 * Session-scoped variables that belong to *this* Claude Code process when the
 * bridge happens to be launched from inside one. Passing them down makes the
 * child think it is a nested session. Stripped so the worker behaves exactly as
 * it does when the desktop app starts it normally.
 */
const SESSION_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH",
  "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
];

/**
 * Finds the real executable so the child never needs a shell.
 *
 * `shell: true` would let anything interpolated into the argv reach a command
 * interpreter, and the system prompt is interpolated into the argv. Resolving
 * `claude` to `claude.exe` up front removes the question entirely; a `.cmd`
 * shim (npm-global installs) is the one case that still needs one, and is
 * reported so the caller knows.
 */
export function resolveBin(bin) {
  if (process.platform !== "win32") return { command: bin, shell: false };
  if (/\.(exe|cmd|bat)$/i.test(bin)) return { command: bin, shell: /\.(cmd|bat)$/i.test(bin) };

  const directories = isAbsolute(bin) || bin.includes("/") || bin.includes("\\")
    ? [""]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean);

  for (const directory of directories) {
    for (const extension of [".exe", ".cmd", ".bat"]) {
      const candidate = directory === "" ? bin + extension : join(directory, bin + extension);
      try {
        accessSync(candidate, constants.X_OK);
        return { command: candidate, shell: extension !== ".exe" };
      } catch {
        // Next candidate.
      }
    }
  }
  // Let spawn fail with ENOENT and be classified as `not_installed`.
  return { command: bin, shell: false };
}

/**
 * One long-lived Claude Code process, plus the bookkeeping that makes it safe
 * to rely on: a bounded queue, per-request deadlines, crash restarts, an idle
 * recycle, and metrics for every one of those.
 *
 * Events: `state` (name), `metrics`, `log` (line), `reset` (session id).
 */
export class ClaudeWorker extends EventEmitter {
  constructor(options = {}) {
    super();
    this.bin = options.bin ?? "claude";
    this.model = options.model ?? "sonnet";
    /** Stable across the process's life, so the API's prompt cache can hit it. */
    this.systemPrompt = options.systemPrompt ?? null;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.queueLimit = options.queueLimit ?? 8;
    /** Longest a job may sit in the queue before it is not worth sending. */
    this.queueTimeoutMs = options.queueTimeoutMs ?? 30_000;
    /** 0 disables the idle recycle. */
    this.idleRecycleMs = options.idleRecycleMs ?? 30 * 60_000;
    this.partialMessages = options.partialMessages !== false;
    this.keepSessionEnv = options.keepSessionEnv === true;
    /** Claude Code effort level, or null for the CLI default. */
    this.effort = options.effort ?? null;
    /** Drop the CLI's dynamic coding-agent system sections. */
    this.leanSystemPrompt = options.leanSystemPrompt === true;
    /**
     * Turns the current conversation holds. Zero after a spawn or a `/clear`.
     * Reported with every result so the caller can tell a continued
     * conversation from one a crash silently emptied.
     */
    this.turnsInSession = 0;
    /**
     * The CLI reports `total_cost_usd` cumulatively over a conversation. The
     * cost of one turn is the difference from the previous result in the same
     * conversation; this remembers the previous total.
     */
    this.sessionCostUsd = 0;
    this.onLog = options.onLog ?? (() => {});

    /** "stopped" | "starting" | "ready" | "busy" | "restarting" | "failed" */
    this.state = "stopped";
    this.child = null;
    this.pid = null;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    this.startedAt = null;
    this.lastJobAt = null;
    this.sessionId = null;
    this.cliVersion = null;
    this.startPromise = null;
    this.consecutiveRestarts = 0;
    this.stopping = false;
    this.idleTimer = null;
    this.fatal = null;
    /** Set when restarting on our own would only repeat a known failure. */
    this.blocked = false;
    this.promptDir = null;
    this.promptFile = null;

    /**
     * Turns the CLI owes us an answer for, oldest first. The CLI answers stdin
     * messages strictly in order, so a FIFO is enough to match `result` events
     * to the thing that asked for them — including the `/clear` turns, which
     * produce a result of their own and would otherwise be mistaken for a
     * generation.
     */
    this.turns = [];
    /** Jobs waiting for the worker. */
    this.queue = [];
    /** Resolves once the trailing `/clear` for the previous job has landed. */
    this.clearBarrier = Promise.resolve();

    this.metrics = freshMetrics();
  }

  // --- lifecycle -----------------------------------------------------------

  /** Idempotent, and safe to call concurrently: everyone waits on one spawn. */
  async start() {
    if (this.state === "ready" || this.state === "busy") return true;
    if (this.blocked) return false;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnWorker().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async spawnWorker() {
    this.setState("starting");
    this.stopping = false;
    this.fatal = null;
    const startedAt = Date.now();

    const args = [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      // stream-json output is only emitted in verbose mode.
      "--verbose",
      "--model",
      this.model,
      // This is a text generator, not an agent. No tools at all is both safer
      // and materially cheaper than denying them one by one: the tool
      // definitions never enter the system prompt in the first place.
      "--tools",
      "",
      "--no-session-persistence",
      "--strict-mcp-config",
      // The `=` form with an empty value loads no setting sources. Two argv
      // entries would make the parser report a missing argument instead.
      // Loading none matters: a user hook or output style on this machine would
      // otherwise reshape generated chat messages.
      "--setting-sources=",
    ];
    if (this.partialMessages) args.push("--include-partial-messages");
    if (this.effort) args.push("--effort", this.effort);
    // The chatter has no tools, no MCP and its own narrow system prompt; the
    // CLI's dynamic coding-agent sections are dead weight in every request.
    if (this.leanSystemPrompt) args.push("--exclude-dynamic-system-prompt-sections");
    // Replacing the system prompt rather than appending to it drops Claude
    // Code's whole coding-agent preamble from every request.
    //
    // Via a file, not argv: the community brief is ~36k characters and Windows
    // caps a command line at 32,767, so passing it as an argument fails with
    // ENAMETOOLONG on exactly the machine this app targets.
    const promptFile = this.writeSystemPrompt();
    if (promptFile) args.push("--system-prompt-file", promptFile);

    const { command, shell } = resolveBin(this.bin);

    let child;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell,
        windowsHide: true,
        env: this.childEnv(),
      });
    } catch (err) {
      return this.failStart(classifyText(String(err?.message ?? err)), String(err?.message ?? err));
    }

    this.child = child;
    this.pid = child.pid ?? null;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    this.turns = [];

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this.consume(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on("error", (err) => this.onExit(null, String(err?.message ?? err)));
    child.on("exit", (code, signal) => this.onExit(code, signal ? `signal ${signal}` : null));

    // The CLI does not announce itself until it has something to do: no
    // `system:init` is emitted until the first stdin message arrives. So the
    // readiness probe is a `/clear` — a local conversation reset that costs no
    // tokens and makes no API call, but forces the whole startup path (config,
    // session, tool set) to run and report back. That is what "warm" means
    // here, and it is why the first real Twitch message does not pay for it.
    const primed = await Promise.race([
      this.sendTurn("/clear", { timeoutMs: READY_TIMEOUT_MS }),
      new Promise((resolve) => {
        const onExit = () => resolve(null);
        this.once("exit-signal", onExit);
        // Cleaned up by the settle path below; a stray listener on a restarting
        // worker would fire against the wrong process.
        setTimeout(() => this.off("exit-signal", onExit), READY_TIMEOUT_MS + 1_000).unref?.();
      }),
    ]);

    if (!primed || primed.__bridgeError) {
      const detail =
        primed?.message || this.stderrTail.trim() || "the worker did not report ready";
      return this.failStart(classifyText(detail), detail);
    }
    if (primed.is_error === true) {
      const classified = classifyResult(primed);
      return this.failStart(classified.code, classified.message);
    }

    this.startedAt = Date.now();
    this.turnsInSession = 0;
    this.sessionCostUsd = 0;
    this.metrics.startupMs.push(this.startedAt - startedAt);
    this.metrics.starts += 1;
    this.consecutiveRestarts = 0;
    this.setState("ready");
    this.armIdleTimer();
    this.onLog(`worker ready in ${this.startedAt - startedAt}ms (pid ${this.pid})`);
    return true;
  }

  /**
   * Puts the system prompt somewhere the CLI can read it.
   *
   * Written into a private temp directory (0700 where the platform honours it)
   * and removed when the worker stops. It holds the community brief, which is
   * not a secret, but leaving files behind on every restart would be.
   */
  writeSystemPrompt() {
    this.clearSystemPromptFile();
    if (!this.systemPrompt) return null;
    try {
      this.promptDir = mkdtempSync(join(tmpdir(), "tim-bridge-"));
      const file = join(this.promptDir, "system-prompt.txt");
      writeFileSync(file, this.systemPrompt, { encoding: "utf8", mode: 0o600 });
      this.promptFile = file;
      return file;
    } catch (err) {
      this.onLog(`could not write the system prompt: ${String(err?.message ?? err)}`);
      this.promptDir = null;
      this.promptFile = null;
      return null;
    }
  }

  clearSystemPromptFile() {
    if (!this.promptDir) return;
    try {
      rmSync(this.promptDir, { recursive: true, force: true });
    } catch {
      // A temp file we could not remove is not worth failing a restart over.
    }
    this.promptDir = null;
    this.promptFile = null;
  }

  childEnv() {
    const env = { ...process.env };
    if (!this.keepSessionEnv) {
      for (const key of SESSION_ENV_KEYS) delete env[key];
    }
    // Never let the worker inherit the bridge's own secret.
    delete env.BRIDGE_TOKEN;
    return env;
  }

  failStart(code, detail) {
    this.killChild();
    this.fatal = { code, message: detail || describe(code) };
    // A missing CLI or a dead sign-in will not fix itself; anything else might,
    // so the next request is allowed to try again.
    this.blocked = FAILURES[code]?.retryable === false;
    this.setState("failed");
    this.metrics.startFailures += 1;
    this.onLog(`worker failed to start: ${code} — ${detail}`);
    return false;
  }

  /** Graceful: close stdin, let the CLI exit, then insist. */
  async stop(reason = "stopped") {
    this.stopping = true;
    this.clearIdleTimer();
    const child = this.child;
    if (!child) {
      this.clearSystemPromptFile();
      this.setState("stopped");
      return;
    }
    this.failPending("cancelled", "The bridge is shutting down.");
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.killChild();
        resolve();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.child = null;
    this.pid = null;
    this.clearSystemPromptFile();
    this.setState("stopped");
    this.onLog(`worker ${reason}`);
  }

  /** Explicit restarts clear a block: someone has decided to try again. */
  async restart(reason = "restart") {
    this.metrics.restarts += 1;
    this.metrics.lastRestartAt = Date.now();
    this.metrics.lastRestartReason = reason;
    await this.stop(reason);
    this.blocked = false;
    this.fatal = null;
    this.consecutiveRestarts = 0;
    return this.start();
  }

  killChild() {
    if (!this.child) return;
    try {
      this.child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    this.child = null;
    this.pid = null;
  }

  onExit(code, detail) {
    const wasRunning = this.state === "ready" || this.state === "busy";
    this.child = null;
    this.pid = null;
    // A spawn that dies before it is ready is `spawnWorker`'s to report; it is
    // waiting on this signal and will classify the stderr it collected.
    this.emit("exit-signal");
    if (!wasRunning || this.stopping) return;

    this.onLog(`worker exited (code ${code ?? "?"}${detail ? ", " + detail : ""})`);
    this.failPending("worker_crashed", detail || `The worker exited with code ${code ?? "unknown"}.`);
    this.setState("restarting");
    this.metrics.crashes += 1;
    this.consecutiveRestarts += 1;

    if (this.consecutiveRestarts > MAX_CONSECUTIVE_RESTARTS) {
      this.fatal = {
        code: "worker_crashed",
        message: `The Claude worker crashed ${this.consecutiveRestarts} times in a row and will not be restarted automatically. Reconnect to try again.`,
      };
      // Respawning a seventh time would only produce a seventh crash. Say so,
      // and wait for someone to reconnect.
      this.blocked = true;
      this.setState("failed");
      return;
    }

    // Full jitter so a machine-wide problem does not produce a tight respawn
    // loop pinned to one interval.
    const ceiling = Math.min(20_000, 500 * 2 ** (this.consecutiveRestarts - 1));
    const wait = Math.floor(Math.random() * ceiling) + 250;
    this.metrics.restarts += 1;
    this.metrics.lastRestartAt = Date.now();
    this.metrics.lastRestartReason = "crash";
    setTimeout(() => {
      if (this.stopping) return;
      void this.start().then(() => this.drain());
    }, wait).unref?.();
  }

  // --- stdout ---------------------------------------------------------------

  consume(chunk) {
    this.stdoutBuffer += chunk;
    let index;
    while ((index = this.stdoutBuffer.indexOf("\n")) !== -1) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line === "") continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // A non-JSON line on a JSON stream is worth knowing about but is not
        // itself a failure; the CLI prints the odd warning here.
        this.onLog(`worker: unparseable line ${line.slice(0, 160)}`);
        continue;
      }
      this.handle(message);
    }
    // A single line larger than this means something is very wrong upstream.
    if (this.stdoutBuffer.length > 8_000_000) this.stdoutBuffer = "";
  }

  handle(message) {
    const head = this.turns[0] ?? null;

    switch (message.type) {
      case "system":
        if (message.subtype === "init") {
          // Emitted once per turn, carrying the conversation's session id: the
          // value that changes when `/clear` lands and stays put when it does not.
          this.sessionId = message.session_id ?? null;
          this.cliVersion = message.claude_code_version ?? this.cliVersion;
        } else if (message.subtype === "conversation_reset") {
          this.sessionId = message.session_id ?? this.sessionId;
          this.turnsInSession = 0;
          this.sessionCostUsd = 0;
          this.emit("reset", this.sessionId);
        }
        return;

      case "stream_event":
        // First token out of the model. The only reason partial messages are
        // enabled at all: nothing partial is ever forwarded to Twitch.
        if (head && head.firstTokenAt === null && isTextDelta(message)) {
          head.firstTokenAt = Date.now();
        }
        return;

      case "assistant":
        if (head && head.firstTokenAt === null) head.firstTokenAt = Date.now();
        return;

      case "control_response":
        return;

      case "result": {
        const turn = this.turns.shift();
        if (!turn) return;
        turn.settle(message);
        return;
      }

      default:
        return;
    }
  }

  // --- turns ----------------------------------------------------------------

  /**
   * Writes one user message and returns the CLI's result envelope for it.
   *
   * A prompt that begins with "/" would be read as a slash command, so it is
   * nudged onto the next line first. That is not hypothetical: chat messages
   * beginning with a slash are ordinary Twitch content.
   */
  sendTurn(text, { timeoutMs = null } = {}) {
    return new Promise((resolve) => {
      if (!this.child || !this.child.stdin.writable) {
        resolve({ __bridgeError: "worker_crashed", message: "The worker is not running." });
        return;
      }

      const turn = {
        firstTokenAt: null,
        settle: (payload) => {
          if (turn.done) return;
          turn.done = true;
          clearTimeout(turn.timer);
          resolve(payload);
        },
        done: false,
        timer: null,
      };
      if (timeoutMs) {
        turn.timer = setTimeout(() => {
          if (turn.done) return;
          this.abandon(turn);
        }, timeoutMs);
      }
      this.turns.push(turn);

      const payload = {
        type: "user",
        message: { role: "user", content: [{ type: "text", text }] },
        parent_tool_use_id: null,
        session_id: this.sessionId ?? "bridge",
      };
      try {
        this.child.stdin.write(JSON.stringify(payload) + "\n");
      } catch (err) {
        turn.settle({ __bridgeError: "worker_crashed", message: String(err?.message ?? err) });
      }
    });
  }

  /**
   * A turn ran past its deadline.
   *
   * Interrupt first — that is the CLI's own supported cancellation and leaves
   * the process usable — and only kill if it does not take. Streaming exists in
   * this bridge precisely so an over-long generation can be stopped like this.
   */
  abandon(turn) {
    this.metrics.timeouts += 1;
    this.interrupt();
    turn.settle({ __bridgeError: "timeout", message: describe("timeout") });

    // The turn deliberately stays in the FIFO. The CLI will still emit a result
    // for it, and leaving it in place means that result pops the right entry
    // and settles nothing — remove it here and the stale result would answer
    // the *next* request instead.
    const escalate = setTimeout(() => {
      if (!this.turns.includes(turn)) return;
      this.onLog("worker did not answer an interrupt; restarting");
      void this.restart("interrupt ignored");
    }, INTERRUPT_GRACE_MS);
    escalate.unref?.();
  }

  interrupt() {
    if (!this.child || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: `bridge_${randomUUID()}`,
          request: { subtype: "interrupt" },
        }) + "\n",
      );
    } catch {
      // The exit handler will deal with it.
    }
  }

  // --- jobs -----------------------------------------------------------------

  /**
   * Enqueue one generation.
   *
   * @returns a result envelope: `{ ok, text, usage, timings }` or
   *          `{ ok: false, code, message }`, never a thrown error.
   */
  submit(prompt, options = {}) {
    if (typeof prompt !== "string" || prompt.trim() === "") {
      return Promise.resolve(fail("invalid_request", "A prompt is required."));
    }
    if (this.queue.length >= this.queueLimit) {
      this.metrics.rejected += 1;
      return Promise.resolve(
        fail("queue_full", `The bridge already has ${this.queue.length} requests waiting.`),
      );
    }

    return new Promise((resolve) => {
      const job = {
        id: options.requestId ?? randomUUID(),
        prompt,
        /** Keep the conversation after this turn (a persistent session epoch). */
        keepConversation: options.keepConversation === true,
        /** Clear the conversation before this turn. */
        resetBefore: options.resetBefore === true,
        timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
        enqueuedAt: Date.now(),
        resolve,
        settled: false,
        expiry: null,
      };
      job.expiry = setTimeout(() => {
        if (job.settled) return;
        job.settled = true;
        this.queue = this.queue.filter((entry) => entry !== job);
        this.metrics.queueExpired += 1;
        resolve(fail("timeout", "The request waited too long in the bridge queue."));
      }, this.queueTimeoutMs);
      job.expiry.unref?.();

      this.queue.push(job);
      this.metrics.queueHighWater = Math.max(this.metrics.queueHighWater, this.queue.length);
      void this.drain();
    });
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        // A block means starting again would only reproduce the same failure —
        // no CLI on the machine, a dead sign-in, or a worker that has crashed
        // on every attempt. Fail fast and say why rather than spin.
        if (this.blocked && this.fatal) {
          const job = this.queue.shift();
          this.finish(job, fail(this.fatal.code, this.fatal.message));
          continue;
        }
        if (this.state !== "ready" && this.state !== "busy") {
          const started = await this.start();
          if (!started) {
            const job = this.queue.shift();
            const reason = this.fatal ?? { code: "worker_crashed", message: describe("worker_crashed") };
            this.finish(job, fail(reason.code, reason.message));
            continue;
          }
        }
        const job = this.queue.shift();
        if (!job || job.settled) continue;
        await this.run(job);
      }
    } finally {
      this.draining = false;
      if (this.state === "busy") this.setState("ready");
      this.armIdleTimer();
    }
  }

  async run(job) {
    this.setState("busy");
    this.clearIdleTimer();

    // The previous job's `/clear` almost always landed while we were idle. On
    // the rare occasion it has not, waiting here is what keeps request N+1 from
    // inheriting request N's context.
    await this.clearBarrier;

    // An explicit epoch reset: empty the conversation now, then run the turn
    // in the fresh one. A conversation that is already empty needs no reset.
    if (job.resetBefore && this.turnsInSession > 0) {
      const cleared = await this.sendTurn("/clear", { timeoutMs: 10_000 });
      if (cleared?.__bridgeError) {
        this.onLog("worker could not reset its conversation before a turn; restarting");
        await this.restart("reset failed");
        this.finish(job, fail("worker_crashed", "The worker had to restart before the turn."));
        return;
      }
      this.metrics.resets += 1;
    }

    const startedAt = Date.now();
    const queueDelayMs = startedAt - job.enqueuedAt;
    const text = job.prompt.startsWith("/") ? "\n" + job.prompt : job.prompt;
    const turnRef = { current: null };

    const envelope = await this.sendTurnTracked(text, job.timeoutMs, turnRef);
    const completedAt = Date.now();
    const firstTokenAt = turnRef.current?.firstTokenAt ?? null;

    const timings = {
      queueDelayMs,
      generationMs: completedAt - startedAt,
      timeToFirstTokenMs: firstTokenAt === null ? null : firstTokenAt - startedAt,
      totalMs: completedAt - job.enqueuedAt,
    };

    if (!envelope?.__bridgeError) this.turnsInSession += 1;

    // A one-off request resets the conversation for whoever comes next, fired
    // now rather than before the next job so the cost lands in the idle gap.
    // A persistent-session turn keeps it: the caller owns compaction and asks
    // for a reset itself.
    if (!job.keepConversation) this.scheduleClear();

    if (envelope?.__bridgeError) {
      this.metrics.failures += 1;
      this.metrics.byCode[envelope.__bridgeError] = (this.metrics.byCode[envelope.__bridgeError] ?? 0) + 1;
      this.finish(job, { ...fail(envelope.__bridgeError, envelope.message), timings });
      return;
    }

    const outcome = interpret(envelope);
    this.lastJobAt = completedAt;
    this.metrics.jobs += 1;

    // Per-turn cost from the cumulative figure. A total below the previous one
    // means the conversation was reset underneath us; start counting again.
    if (outcome.ok && typeof outcome.usage?.costUsd === "number") {
      const total = outcome.usage.costUsd;
      const turnCost = total >= this.sessionCostUsd ? total - this.sessionCostUsd : total;
      this.sessionCostUsd = total;
      outcome.usage.sessionCostUsd = total;
      outcome.usage.costUsd = turnCost;
    }

    if (!outcome.ok) {
      this.metrics.failures += 1;
      this.metrics.byCode[outcome.code] = (this.metrics.byCode[outcome.code] ?? 0) + 1;
      this.finish(job, { ...outcome, timings });
      return;
    }

    this.metrics.latencies.push(timings.generationMs);
    if (timings.timeToFirstTokenMs !== null) {
      this.metrics.firstTokenMs.push(timings.timeToFirstTokenMs);
    }
    this.metrics.queueDelays.push(queueDelayMs);
    if (typeof outcome.usage?.inputTokens === "number") {
      this.metrics.inputTokens += outcome.usage.inputTokens;
      this.metrics.tokenSamples += 1;
    }
    if (typeof outcome.usage?.cacheReadTokens === "number") this.metrics.cacheReadTokens += outcome.usage.cacheReadTokens;
    if (typeof outcome.usage?.cacheCreationTokens === "number") this.metrics.cacheCreationTokens += outcome.usage.cacheCreationTokens;
    if (typeof outcome.usage?.outputTokens === "number") {
      this.metrics.outputTokens += outcome.usage.outputTokens;
    }
    if (typeof outcome.usage?.costUsd === "number") this.metrics.costUsd += outcome.usage.costUsd;

    this.finish(job, {
      ...outcome,
      timings,
      sessionId: this.sessionId,
      turnsInSession: this.turnsInSession,
      contextTokens: outcome.contextTokens,
    });
  }

  /** `sendTurn`, but with a handle on the turn so timings can be read back. */
  sendTurnTracked(text, timeoutMs, ref) {
    const promise = this.sendTurn(text, { timeoutMs });
    ref.current = this.turns[this.turns.length - 1] ?? null;
    return promise;
  }

  scheduleClear() {
    this.clearBarrier = (async () => {
      if (!this.child || this.stopping) return;
      const before = this.sessionId;
      const envelope = await this.sendTurn("/clear", { timeoutMs: 10_000 });
      if (envelope?.__bridgeError) {
        this.onLog("worker could not reset its conversation; restarting");
        await this.restart("clear failed");
        return;
      }
      this.metrics.resets += 1;
      if (before && this.sessionId === before) {
        // The reset is what keeps context from accumulating. If it silently
        // stopped working, a restart is the honest fallback.
        this.onLog("worker session id did not change after /clear; restarting");
        await this.restart("clear ineffective");
      }
    })().catch(() => {});
  }

  finish(job, result) {
    if (!job || job.settled) return;
    job.settled = true;
    clearTimeout(job.expiry);
    job.resolve({ requestId: job.id, ...result });
  }

  failPending(code, message) {
    for (const turn of this.turns.splice(0)) turn.settle({ __bridgeError: code, message });
    for (const job of this.queue.splice(0)) this.finish(job, fail(code, message));
  }

  // --- idle -----------------------------------------------------------------

  armIdleTimer() {
    this.clearIdleTimer();
    if (this.idleRecycleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.state !== "ready" || this.queue.length > 0) return;
      this.onLog(`worker idle for ${Math.round(this.idleRecycleMs / 1000)}s; recycling`);
      this.metrics.idleRecycles += 1;
      // Stop rather than restart: the next request pays one cold start, and in
      // exchange a machine left running overnight is not holding a process with
      // a sign-in that expired hours ago.
      void this.stop("idle");
    }, this.idleRecycleMs);
    this.idleTimer.unref?.();
  }

  clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  // --- reporting ------------------------------------------------------------

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }

  health() {
    return {
      state: this.state,
      warm: this.state === "ready" || this.state === "busy",
      pid: this.pid,
      model: this.model,
      cliVersion: this.cliVersion,
      sessionId: this.sessionId,
      turnsInSession: this.turnsInSession,
      startedAt: this.startedAt,
      uptimeMs: this.startedAt === null ? null : Date.now() - this.startedAt,
      queueDepth: this.queue.length,
      queueLimit: this.queueLimit,
      inFlight: this.turns.length,
      lastJobAt: this.lastJobAt,
      fatal: this.fatal,
      systemPromptChars: this.systemPrompt ? this.systemPrompt.length : 0,
    };
  }

  snapshot() {
    return summariseMetrics(this.metrics);
  }

  resetMetrics() {
    this.metrics = freshMetrics();
  }
}

/** The reportable shape of a metrics block, for one worker or a merged pool. */
function summariseMetrics(m) {
  return {
    jobs: m.jobs,
    failures: m.failures,
    rejected: m.rejected,
    queueExpired: m.queueExpired,
    timeouts: m.timeouts,
    byCode: { ...m.byCode },
    starts: m.starts,
    startFailures: m.startFailures,
    restarts: m.restarts,
    crashes: m.crashes,
    idleRecycles: m.idleRecycles,
    resets: m.resets,
    lastRestartAt: m.lastRestartAt,
    lastRestartReason: m.lastRestartReason,
    queueHighWater: m.queueHighWater,
    startupMs: summarise(m.startupMs),
    generationMs: summarise(m.latencies),
    timeToFirstTokenMs: summarise(m.firstTokenMs),
    queueDelayMs: summarise(m.queueDelays),
    inputTokens: m.inputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheCreationTokens: m.cacheCreationTokens,
    outputTokens: m.outputTokens,
    averageInputTokens: m.tokenSamples === 0 ? null : Math.round(m.inputTokens / m.tokenSamples),
    // The whole prompt as the model saw it, every kind of input token.
    averagePromptTokens:
      m.tokenSamples === 0 ? null : Math.round((m.inputTokens + m.cacheReadTokens + m.cacheCreationTokens) / m.tokenSamples),
    averageOutputTokens: m.tokenSamples === 0 ? null : Math.round(m.outputTokens / m.tokenSamples),
      costUsd: m.costUsd,
  };
}

/**
 * One warm worker is right for a room-paced chatter and wrong for a per-account
 * one.
 *
 * With every account on its own 1–5s timer, several generations are due at the
 * same moment, and a single conversation can only run them one after another —
 * so the configured interval quietly becomes "however long a generation takes".
 * This pool answers that by growing: a second and third process are started
 * only when a request would otherwise have waited behind one, and they recycle
 * themselves when the burst is over. Idle cost stays one process.
 *
 * Each member is its own conversation, so concurrency never mixes two requests'
 * context — the thing the `/clear` discipline exists to prevent.
 */
export class WorkerPool {
  constructor(options = {}) {
    this.options = options;
    this.maxWorkers = Math.max(1, options.maxWorkers ?? 3);
    this.onLog = options.onLog ?? (() => {});
    this.workers = [new ClaudeWorker(options)];
    this.grown = 0;
  }

  get primary() {
    return this.workers[0];
  }

  get model() {
    return this.primary.model;
  }

  set model(value) {
    for (const worker of this.workers) worker.model = value;
  }

  get systemPrompt() {
    return this.primary.systemPrompt;
  }

  set systemPrompt(value) {
    for (const worker of this.workers) worker.systemPrompt = value;
  }

  get state() {
    return this.primary.state;
  }

  start() {
    return this.primary.start();
  }

  /** Busy plus queued: what a new request would have to wait behind. */
  static load(worker) {
    return (worker.state === "busy" ? 1 : 0) + worker.queue.length;
  }

  submit(prompt, options = {}) {
    let best = this.workers[0];
    for (const worker of this.workers) {
      if (WorkerPool.load(worker) < WorkerPool.load(best)) best = worker;
    }

    // Only grow when the request would actually have waited. A pool that grows
    // on arrival rather than on contention is just three idle processes.
    if (WorkerPool.load(best) > 0 && this.workers.length < this.maxWorkers) {
      const extra = new ClaudeWorker({
        ...this.options,
        // Extras are for bursts. Left at the primary's half-hour they would
        // hold a process, and a sign-in, long after the burst that needed them.
        idleRecycleMs: Math.min(60_000, this.options.idleRecycleMs || 60_000) || 60_000,
        onLog: (line) => this.onLog(`[+${this.workers.length}] ${line}`),
      });
      extra.model = this.primary.model;
      extra.systemPrompt = this.primary.systemPrompt;
      this.workers.push(extra);
      this.grown += 1;
      this.onLog(`grew the pool to ${this.workers.length} workers under load`);
      best = extra;
    }

    return best.submit(prompt, options);
  }

  async restart(reason = "restart") {
    // Shed the extras: whatever caused the restart, one healthy process is the
    // right thing to come back to.
    const extras = this.workers.slice(1);
    this.workers = [this.primary];
    await Promise.all(extras.map((worker) => worker.stop("pool restart")));
    return this.primary.restart(reason);
  }

  async stop(reason = "stopped") {
    await Promise.all(this.workers.map((worker) => worker.stop(reason)));
  }

  health() {
    const members = this.workers.map((worker) => worker.health());
    const primary = members[0];
    return {
      ...primary,
      // Aggregated so the panel can say one thing about "the worker" while the
      // detail is still there for anyone who wants it.
      state: members.some((m) => m.state === "ready")
        ? "ready"
        : members.some((m) => m.state === "busy")
          ? "busy"
          : primary.state,
      warm: members.some((m) => m.warm),
      queueDepth: members.reduce((sum, m) => sum + m.queueDepth, 0),
      queueLimit: members.reduce((sum, m) => sum + m.queueLimit, 0),
      inFlight: members.reduce((sum, m) => sum + m.inFlight, 0),
      workers: members.length,
      maxWorkers: this.maxWorkers,
      members,
    };
  }

  snapshot() {
    const merged = freshMetrics();
    for (const worker of this.workers) {
      const m = worker.metrics;
      for (const key of ["jobs", "failures", "rejected", "queueExpired", "timeouts", "starts",
        "startFailures", "restarts", "crashes", "idleRecycles", "resets", "inputTokens",
        "cacheReadTokens", "cacheCreationTokens", "outputTokens", "tokenSamples", "costUsd"]) {
        merged[key] += m[key];
      }
      merged.queueHighWater = Math.max(merged.queueHighWater, m.queueHighWater);
      for (const [code, count] of Object.entries(m.byCode)) {
        merged.byCode[code] = (merged.byCode[code] ?? 0) + count;
      }
      for (const key of ["startupMs", "latencies", "firstTokenMs", "queueDelays"]) {
        merged[key].push(...m[key]);
      }
      if (m.lastRestartAt && (!merged.lastRestartAt || m.lastRestartAt > merged.lastRestartAt)) {
        merged.lastRestartAt = m.lastRestartAt;
        merged.lastRestartReason = m.lastRestartReason;
      }
    }
    return { ...summariseMetrics(merged), workers: this.workers.length, poolGrowths: this.grown };
  }

  resetMetrics() {
    for (const worker of this.workers) worker.resetMetrics();
    this.grown = 0;
  }
}

// --- helpers ----------------------------------------------------------------

function freshMetrics() {
  return {
    jobs: 0,
    failures: 0,
    rejected: 0,
    queueExpired: 0,
    timeouts: 0,
    byCode: {},
    starts: 0,
    startFailures: 0,
    restarts: 0,
    crashes: 0,
    idleRecycles: 0,
    resets: 0,
    lastRestartAt: null,
    lastRestartReason: null,
    queueHighWater: 0,
    startupMs: [],
    latencies: [],
    firstTokenMs: [],
    queueDelays: [],
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    tokenSamples: 0,
    costUsd: 0,
  };
}

function isTextDelta(message) {
  const event = message.event ?? message;
  return event?.type === "content_block_delta" || event?.type === "content_block_start";
}

function fail(code, message) {
  return { ok: false, code, message: message || describe(code) };
}

/** Turns a CLI result envelope into this bridge's own shape. */
function interpret(payload) {
  if (!payload || typeof payload !== "object") {
    return fail("malformed_response", "The worker returned no result envelope.");
  }

  if (payload.is_error === true || payload.subtype === "error_during_execution") {
    const classified = classifyResult(payload);
    return {
      ok: false,
      code: classified.code,
      message: classified.message,
      resetAt: classified.resetAt,
    };
  }

  const text = typeof payload.result === "string" ? payload.result.trim() : "";
  if (text === "") return fail("empty_response", describe("empty_response"));

  return {
    ok: true,
    text,
    sessionId: payload.session_id ?? null,
    model: payload.modelUsage ? (Object.keys(payload.modelUsage)[0] ?? null) : null,
    usage: {
      // Straight from the CLI, so these are counts rather than estimates.
      inputTokens: payload.usage?.input_tokens ?? null,
      outputTokens: payload.usage?.output_tokens ?? null,
      cacheReadTokens: payload.usage?.cache_read_input_tokens ?? null,
      cacheCreationTokens: payload.usage?.cache_creation_input_tokens ?? null,
      costUsd: typeof payload.total_cost_usd === "number" ? payload.total_cost_usd : null,
      exact: true,
    },
    // Everything the model read this turn: the size of the conversation.
    contextTokens:
      (payload.usage?.input_tokens ?? 0) +
      (payload.usage?.cache_read_input_tokens ?? 0) +
      (payload.usage?.cache_creation_input_tokens ?? 0),
    cliDurationMs: payload.duration_ms ?? null,
    cliApiMs: payload.duration_api_ms ?? null,
  };
}

/** p50/p95 without a dependency, and honest about small samples. */
export function summarise(values) {
  if (!values || values.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, max: null, mean: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    count: sorted.length,
    min: sorted[0],
    p50: at(0.5),
    p95: at(0.95),
    max: sorted[sorted.length - 1],
    mean: Math.round(total / sorted.length),
  };
}
