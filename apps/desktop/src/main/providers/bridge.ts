import { safeStorage } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_BRIDGE_METRICS,
  type BridgeBackoff,
  type BridgeLaunchMode,
  type BridgeMetrics,
  type BridgeStatus,
  type BridgeTokenStorage,
  type BridgeWorkerStatus,
} from "../../shared/types";
import type { ClaudeProvider, GenerateRequest, GenerateResult } from "./types";

/**
 * Talks to the local bridge, and owns its process when the app started it.
 *
 * Two things this class deliberately does not do. It never sees an Anthropic
 * credential: the bridge runs Claude Code's own headless mode under whatever
 * account the CLI is signed into, and the only auth surfaces either process
 * touches are `claude auth status` and `claude auth login`. And in the normal
 * (managed) mode it never writes a secret to disk: the bridge token is minted
 * per launch, handed to the child over its stdin, and dies with the processes.
 *
 * Transport is a local IPC endpoint — a named pipe on Windows, a Unix domain
 * socket elsewhere — so a managed bridge binds no TCP port at all. `manual`
 * mode keeps HTTP on 127.0.0.1 for a bridge someone runs in a terminal.
 */

/** Where the bridge script lives, dev and packaged. */
function scriptPath(): string | null {
  const candidates = [
    // Packaged: copied in as an extraResource.
    process.resourcesPath ? join(process.resourcesPath, "bridge", "server.mjs") : null,
    // From source: dist/main/providers -> dist/main -> dist -> desktop.
    join(__dirname, "..", "..", "..", "bridge", "server.mjs"),
  ].filter((path): path is string => path !== null);
  return candidates.find((path) => existsSync(path)) ?? null;
}

/**
 * A pipe or socket name nothing else will pick.
 *
 * On Windows the pipe namespace is machine-wide but each pipe is created with
 * the creator's own security descriptor, so only this user can open it. On
 * everything else the socket lives in the per-user temp directory.
 */
function newSocketPath(): string {
  const id = `${process.pid}-${randomBytes(4).toString("hex")}`;
  return process.platform === "win32"
    ? `\\\\.\\pipe\\tim-bridge-${id}`
    : join(tmpdir(), `tim-bridge-${id}.sock`);
}

const HEALTH_TIMEOUT_MS = 8_000;
const GENERATE_TIMEOUT_MS = 120_000;

interface BridgeResponse {
  ok: boolean;
  status: number;
  json: Record<string, unknown> | null;
  error?: string;
}

export interface AuthAction {
  launched: boolean;
  command: string;
  message: string;
  authenticated: boolean;
}

export class BridgeProvider implements ClaudeProvider {
  readonly kind = "bridge" as const;

  private child: ChildProcess | null = null;
  /** True when this app spawned the process, so only then may it stop it. */
  private owned = false;
  private launchMode: BridgeLaunchMode;
  /** Set for a managed bridge; null when talking to a manual one over TCP. */
  private socketPath: string | null = null;
  private token: string;
  private tokenStorage: BridgeTokenStorage;
  private status: BridgeStatus;
  private starting: Promise<BridgeStatus> | null = null;
  private idleMinutes: number;
  /**
   * When the current backoff expires, as a wall clock.
   *
   * Kept as an absolute time rather than as the "remaining" number the bridge
   * reported, because auto mode stops calling the bridge while it is holding —
   * so nothing would ever arrive to tell us the wait was over, and the hold
   * would never lift.
   */
  private backoffUntil: number | null = null;

  private effort: string | null;
  private leanSystemPrompt: boolean;

  constructor(
    private port: number,
    private model: string,
    options: {
      launchMode: BridgeLaunchMode;
      /** Idle minutes before the warm worker is recycled. 0 disables. */
      idleMinutes: number;
      /** Decrypted token for a manual bridge, when one was stored. */
      manualToken: string | null;
      /** Claude Code `--effort` for the chatter worker; null keeps the CLI default. */
      effort?: string | null;
      /** Drop Claude Code's dynamic coding-agent system sections. */
      leanSystemPrompt?: boolean;
    },
    private readonly onChange: () => void,
  ) {
    this.launchMode = options.launchMode;
    this.idleMinutes = options.idleMinutes;
    this.effort = options.effort ?? null;
    this.leanSystemPrompt = options.leanSystemPrompt === true;

    if (this.launchMode === "managed") {
      // Never persisted, never in the environment, never in the process table.
      this.token = randomBytes(32).toString("hex");
      this.tokenStorage = "ephemeral";
    } else {
      this.token = options.manualToken ?? "";
      this.tokenStorage = options.manualToken
        ? safeStorage.isEncryptionAvailable()
          ? "os-keystore"
          : "session-only"
        : "session-only";
    }

    this.status = {
      state: "disconnected",
      endpoint: this.describeEndpoint(),
      transport: this.launchMode === "managed" ? "ipc" : "tcp",
      launchMode: this.launchMode,
      tokenStorage: this.tokenStorage,
      detail: "Bridge has not been started yet.",
      ownedByApp: false,
      cliInstalled: null,
      cliVersion: null,
      authenticated: null,
      authMethod: null,
      authCode: null,
      model,
      worker: null,
      backoff: null,
      holding: false,
      metrics: { ...EMPTY_BRIDGE_METRICS },
      lastLatencyMs: null,
      lastError: null,
      lastErrorCode: null,
      lastCheckedAt: null,
    };
  }

  private describeEndpoint(): string {
    if (this.launchMode === "managed") return this.socketPath ?? "local pipe (not started)";
    return `http://127.0.0.1:${this.port}`;
  }

  getStatus(): BridgeStatus {
    return { ...this.status, metrics: { ...this.status.metrics } };
  }

  setPort(port: number): void {
    if (port === this.port) return;
    this.port = port;
    this.status.endpoint = this.describeEndpoint();
    this.onChange();
  }

  setModel(model: string): void {
    this.model = model;
    this.status.model = model;
    this.onChange();
  }

  setIdleMinutes(minutes: number): void {
    this.idleMinutes = minutes;
  }

  /** Worker launch options. Take effect on the next bridge start. */
  setWorkerOptions(options: { effort: string | null; leanSystemPrompt: boolean }): void {
    this.effort = options.effort;
    this.leanSystemPrompt = options.leanSystemPrompt;
  }

  /**
   * Switching launch mode is a different transport and a different secret, so
   * anything currently running is dropped rather than half-reused.
   */
  async setLaunchMode(mode: BridgeLaunchMode, manualToken: string | null): Promise<void> {
    if (mode === this.launchMode && mode === "managed") return;
    await this.stop();
    this.launchMode = mode;
    this.socketPath = null;
    if (mode === "managed") {
      this.token = randomBytes(32).toString("hex");
      this.tokenStorage = "ephemeral";
    } else {
      this.token = manualToken ?? "";
      this.tokenStorage = manualToken
        ? safeStorage.isEncryptionAvailable()
          ? "os-keystore"
          : "session-only"
        : "session-only";
    }
    this.status.launchMode = mode;
    this.status.transport = mode === "managed" ? "ipc" : "tcp";
    this.status.tokenStorage = this.tokenStorage;
    this.status.endpoint = this.describeEndpoint();
    this.status.state = "disconnected";
    this.status.detail =
      mode === "managed"
        ? "The app will start its own bridge."
        : this.token === ""
          ? "Paste the token the bridge printed when it started."
          : "Ready to connect to a bridge you started yourself.";
    this.onChange();
  }

  /** Pairs with a manually launched bridge. In memory unless a keystore exists. */
  setManualToken(token: string): { stored: boolean; storage: BridgeTokenStorage } {
    this.token = token.trim();
    const canEncrypt = safeStorage.isEncryptionAvailable();
    this.tokenStorage = canEncrypt ? "os-keystore" : "session-only";
    this.status.tokenStorage = this.tokenStorage;
    this.onChange();
    return { stored: canEncrypt, storage: this.tokenStorage };
  }

  /**
   * True when auto mode should stop asking.
   *
   * This is the bridge's own answer rather than a guess from an error string:
   * a rate limit or a spent allowance holds the scheduler, a one-off overload
   * or network blip does not. Evaluated against the clock every time, so the
   * hold lifts on its own the moment the window is over.
   */
  isRateLimited(): boolean {
    if (this.status.cliInstalled === false) return true;
    if (this.status.authenticated === false) return true;
    if (this.backoffUntil !== null && this.backoffUntil > Date.now()) return true;
    if (this.backoffUntil !== null) {
      this.backoffUntil = null;
      this.status.holding = false;
    }
    return false;
  }

  /** The sentence auto mode shows while it is holding, or null. */
  holdReason(): string | null {
    if (!this.isRateLimited()) return null;
    if (this.status.cliInstalled === false) {
      return "Claude Code CLI was not found. Install it, then reconnect the bridge.";
    }
    if (this.status.authenticated === false) {
      return this.status.authCode === "auth_expired"
        ? "The Claude Code sign-in expired. Use Authenticate Claude in the bridge panel."
        : "Claude Code is not signed in. Use Authenticate Claude in the bridge panel.";
    }
    const backoff = this.status.backoff;
    const remaining = this.backoffUntil === null ? 0 : Math.max(0, this.backoffUntil - Date.now());
    const seconds = Math.ceil(remaining / 1000);
    const clock = backoff?.authoritative ? "resets in" : "retrying in about";
    return `${backoff?.message ?? this.status.lastError ?? "Claude is unavailable"} (${clock} ${seconds}s)`;
  }

  /** Keeps the wall-clock deadline and the reported snapshot in step. */
  private noteBackoff(backoff: BridgeBackoff | null): void {
    this.status.backoff = backoff;
    if (backoff?.active && HOLDING_CODES.has(backoff.code ?? "")) {
      this.backoffUntil = Date.now() + backoff.remainingMs;
    } else if (!backoff?.active) {
      this.backoffUntil = null;
    }
    this.status.holding = this.isRateLimited();
  }

  // --- HTTP over IPC or loopback --------------------------------------------

  private request(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    timeoutMs = HEALTH_TIMEOUT_MS,
  ): Promise<BridgeResponse> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: BridgeResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(
        () => finish({ ok: false, status: 0, json: null, error: "timeout" }),
        timeoutMs,
      );

      if (this.token === "") {
        finish({ ok: false, status: 0, json: null, error: "no_token" });
        return;
      }

      // `node:http` rather than Electron's `net`, because only this one can
      // speak to a named pipe or a Unix socket.
      const target =
        this.launchMode === "managed"
          ? { socketPath: this.socketPath ?? "", path, method }
          : { host: "127.0.0.1", port: this.port, path, method };

      if (this.launchMode === "managed" && !this.socketPath) {
        finish({ ok: false, status: 0, json: null, error: "not_started" });
        return;
      }

      const outgoing = httpRequest(
        {
          ...target,
          headers: {
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
          },
        },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            let json: Record<string, unknown> | null = null;
            try {
              json = JSON.parse(text) as Record<string, unknown>;
            } catch {
              json = null;
            }
            const status = response.statusCode ?? 0;
            finish({ ok: status >= 200 && status < 300, status, json });
          });
        },
      );
      outgoing.on("error", (err) => {
        finish({ ok: false, status: 0, json: null, error: err.message });
      });
      if (body !== undefined) outgoing.write(JSON.stringify(body));
      outgoing.end();
    });
  }

  // --- lifecycle -------------------------------------------------------------

  /** Health check. Also the "is something already running there?" probe. */
  async check(): Promise<BridgeStatus> {
    const response = await this.request("/health", "GET");
    this.status.lastCheckedAt = Date.now();

    if (!response.ok) {
      this.status.worker = null;
      this.status.cliInstalled = null;
      this.status.authenticated = null;
      // Unreachable is not the same as holding: there is nothing to wait for,
      // and a stale hold would outlive the bridge that set it.
      this.noteBackoff(null);

      if (response.status === 401) {
        this.status.state = "error";
        this.status.detail =
          this.launchMode === "manual"
            ? "That bridge rejected the token. Paste the one it printed when it started."
            : "Something else is answering on that endpoint. Restart the bridge.";
      } else if (response.error === "no_token") {
        this.status.state = "disconnected";
        this.status.detail = "No token yet. Paste the one the bridge printed when it started.";
      } else if (response.error === "timeout") {
        this.status.state = "error";
        this.status.detail = "The bridge did not respond in time.";
      } else {
        this.status.state = "disconnected";
        this.status.detail = "Bridge is not running.";
      }
      this.onChange();
      return this.getStatus();
    }

    this.absorb(response.json ?? {});
    this.onChange();
    return this.getStatus();
  }

  /** Folds a `/health` body into the status the panel renders. */
  private absorb(body: Record<string, unknown>): void {
    const cli = (body.cli ?? {}) as { installed?: boolean; version?: string | null };
    const auth = (body.auth ?? {}) as {
      loggedIn?: boolean;
      method?: string | null;
      code?: string | null;
      error?: string | null;
    };
    const bridge = (body.bridge ?? {}) as { model?: string; endpoint?: string };
    const worker = (body.worker ?? null) as (BridgeWorkerStatus & { fatal?: unknown }) | null;
    const backoff = (body.backoff ?? null) as BridgeBackoff | null;

    this.status.cliInstalled = cli.installed === true;
    this.status.cliVersion = cli.version ?? null;
    this.status.authenticated = auth.loggedIn === true;
    this.status.authMethod = auth.method ?? null;
    this.status.authCode = auth.code ?? null;
    this.status.model = bridge.model ?? this.model;
    this.status.ownedByApp = this.owned;
    this.noteBackoff(backoff);
    this.status.worker = worker
      ? {
          state: worker.state,
          warm: worker.warm === true,
          pid: worker.pid ?? null,
          uptimeMs: worker.uptimeMs ?? null,
          queueDepth: worker.queueDepth ?? 0,
          queueLimit: worker.queueLimit ?? 0,
          inFlight: worker.inFlight ?? 0,
          systemPromptChars: worker.systemPromptChars ?? 0,
        }
      : null;

    if (!this.status.cliInstalled) {
      this.status.state = "error";
      this.status.detail =
        "Claude Code CLI was not found. Install it and make sure `claude` is on PATH.";
    } else if (!this.status.authenticated) {
      this.status.state = "error";
      this.status.detail =
        this.status.authCode === "auth_expired"
          ? "The Claude Code sign-in expired. Use Authenticate Claude to sign in again."
          : "Claude Code is not signed in. Use Authenticate Claude to start the sign-in.";
    } else if (backoff?.active) {
      this.status.state = "connected";
      const seconds = Math.ceil(backoff.remainingMs / 1000);
      this.status.detail = backoff.authoritative
        ? `Holding until Claude's reset, about ${seconds}s.`
        : `Backing off for about ${seconds}s after a ${backoff.code ?? "failure"}.`;
    } else if (worker && worker.warm !== true) {
      this.status.state = "connected";
      this.status.detail =
        worker.state === "failed"
          ? "The Claude worker is not running."
          : "Connected. The Claude worker is starting.";
    } else {
      this.status.state = "connected";
      this.status.detail = "Ready. The Claude worker is warm.";
    }
  }

  /**
   * Connect to a bridge that is already up, or start one.
   *
   * Attaching to a running instance matters in manual mode: someone may run the
   * bridge in a terminal to watch it, and the app should use it rather than
   * fighting for the endpoint.
   */
  async start(): Promise<BridgeStatus> {
    if (this.starting) return this.starting;
    this.starting = this.startInner().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startInner(): Promise<BridgeStatus> {
    if (this.launchMode === "manual") {
      // Nothing to spawn: the whole point is that someone else is running it.
      return this.check();
    }

    if (this.child && this.socketPath) {
      const existing = await this.check();
      if (existing.state === "connected") return existing;
    }

    const script = scriptPath();
    if (!script) {
      this.status.state = "error";
      this.status.detail = "Bridge script is missing from this installation.";
      this.onChange();
      return this.getStatus();
    }

    this.status.state = "starting";
    this.status.detail = "Starting the bridge…";
    this.onChange();

    this.socketPath = newSocketPath();
    this.status.endpoint = this.describeEndpoint();

    // `process.execPath` is the Electron binary; ELECTRON_RUN_AS_NODE makes it
    // behave as plain Node, so no separate Node install is required.
    // One worker, on purpose. The chatter keeps a persistent room conversation
    // in the worker, and three workers would be three separate memories of the
    // same room. Throughput comes from the candidate buffer, not from parallel
    // conversations.
    const args = [
      script,
      "--socket",
      this.socketPath,
      "--token-stdin",
      "--model",
      this.model,
      "--idle",
      String(Math.max(0, Math.round(this.idleMinutes * 60_000))),
      "--workers",
      "1",
    ];
    if (this.effort) args.push("--effort", this.effort);
    if (this.leanSystemPrompt) args.push("--lean-system-prompt");
    const child = spawn(
      process.execPath,
      args,
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    this.child = child;
    this.owned = true;

    // The secret goes down the pipe and stays there. stdin is deliberately left
    // open afterwards: the bridge treats losing it as "the app has gone" and
    // shuts its Claude worker down rather than leaving it orphaned.
    child.stdin?.write(JSON.stringify({ token: this.token }) + "\n");

    const ready = await new Promise<boolean>((resolve) => {
      let done = false;
      const settle = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => settle(false), 20_000);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes('"ready":true')) settle(true);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.status.lastError = chunk.toString().trim().slice(0, 200);
      });
      child.on("exit", (code) => {
        this.child = null;
        this.owned = false;
        if (this.status.state !== "connected") {
          this.status.state = "error";
          this.status.detail =
            code === 3
              ? "The bridge could not open its local endpoint."
              : `The bridge exited immediately (code ${code ?? "unknown"}).`;
        }
        this.onChange();
        settle(false);
      });
      child.on("error", (err) => {
        this.status.state = "error";
        this.status.detail = `Could not start the bridge: ${err.message}`;
        settle(false);
      });
    });

    if (!ready) {
      this.onChange();
      return this.getStatus();
    }

    // A process that crashes later must not leave the panel saying "Connected".
    child.on("exit", () => {
      this.child = null;
      this.owned = false;
      this.socketPath = null;
      this.status.state = "disconnected";
      this.status.detail = "The bridge stopped.";
      this.status.ownedByApp = false;
      this.status.worker = null;
      this.onChange();
    });

    return this.check();
  }

  /** Only ever stops a process this app started. */
  async stop(): Promise<BridgeStatus> {
    if (this.child && this.owned) {
      const child = this.child;
      this.child = null;
      this.owned = false;
      // Closing stdin is the graceful signal; the bridge stops its Claude
      // worker before exiting so no CLI process is left behind.
      try {
        child.stdin?.end();
      } catch {
        // Already gone.
      }
      setTimeout(() => {
        if (!child.killed) child.kill();
      }, 3_000).unref();
      this.socketPath = null;
      this.status.state = "disconnected";
      this.status.detail = "Bridge stopped.";
      this.status.worker = null;
      this.noteBackoff(null);
    } else if (this.status.state === "connected") {
      this.status.detail =
        "That bridge was not started by this app, so it was left running. Stop it where you started it.";
    }
    this.onChange();
    return this.getStatus();
  }

  async restart(): Promise<BridgeStatus> {
    if (this.launchMode === "manual") {
      // We cannot restart someone else's process, but we can tell theirs to
      // recycle its worker and clear its backoff, which is what "reconnect"
      // means here.
      await this.request("/worker/restart", "POST", undefined, 30_000);
      return this.check();
    }
    await this.stop();
    return this.start();
  }

  /** Recycles the warm Claude process without restarting the bridge itself. */
  async restartWorker(): Promise<BridgeStatus> {
    const response = await this.request("/worker/restart", "POST", undefined, 45_000);
    if (response.ok && response.json) {
      this.absorb(response.json);
      this.status.lastCheckedAt = Date.now();
      this.onChange();
      return this.getStatus();
    }
    return this.check();
  }

  // --- authentication ---------------------------------------------------------

  /**
   * Starts Claude Code's own sign-in.
   *
   * The app does not implement, proxy or observe the flow — it asks the bridge
   * to run `claude auth login` in a terminal the user can see, and then asks
   * `claude auth status` again. No credential passes through either process.
   */
  async authenticate(): Promise<AuthAction> {
    const response = await this.request("/auth/login", "POST", undefined, 15_000);
    const body = (response.json ?? {}) as { launched?: boolean; command?: string; message?: string };
    const outcome: AuthAction = {
      launched: body.launched === true,
      command: body.command ?? "claude auth login",
      message:
        body.message ??
        (response.ok ? "Finish signing in, then re-check." : "Could not start the sign-in."),
      authenticated: false,
    };
    const status = await this.recheckAuth();
    outcome.authenticated = status.authenticated === true;
    return outcome;
  }

  /** Re-asks the CLI whether it is signed in, bypassing the bridge's cache. */
  async recheckAuth(): Promise<BridgeStatus> {
    await this.request("/auth/status?force=1", "GET", undefined, 20_000);
    return this.check();
  }

  // --- generation -------------------------------------------------------------

  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const startedAt = Date.now();
    const response = await this.request(
      "/generate",
      "POST",
      {
        requestId: request.requestId,
        prompt: request.prompt,
        model: request.model ?? this.model,
        systemPrompt: request.systemPrompt,
        keepConversation: request.keepConversation === true,
        resetBefore: request.resetBefore === true,
      },
      GENERATE_TIMEOUT_MS,
    );
    const latencyMs = Date.now() - startedAt;
    this.status.lastLatencyMs = latencyMs;

    if (!response.ok) {
      const message =
        response.status === 401
          ? "The bridge rejected our token. Restart the bridge."
          : response.error === "timeout"
            ? "The bridge did not answer in time."
            : response.error === "no_token"
              ? "The bridge has no token yet."
              : "The bridge is not reachable.";
      this.status.state = response.status === 0 ? "disconnected" : "error";
      this.status.detail = message;
      this.status.lastError = message;
      this.status.lastErrorCode = "bridge_unreachable";
      this.onChange();
      return { ok: false, error: "bridge_unreachable", message, latencyMs };
    }

    const body = (response.json ?? {}) as {
      ok?: boolean;
      text?: string;
      code?: string;
      message?: string;
      skipped?: boolean;
      retryAfterMs?: number;
      backoff?: BridgeBackoff;
      timings?: { queueDelayMs?: number; timeToFirstTokenMs?: number | null; generationMs?: number };
      usage?: {
        inputTokens?: number | null;
        outputTokens?: number | null;
        cacheReadTokens?: number | null;
        cacheCreationTokens?: number | null;
        costUsd?: number | null;
      };
      sessionId?: string | null;
      turnsInSession?: number | null;
      contextTokens?: number | null;
    };

    if (body.backoff) this.noteBackoff(body.backoff);

    if (body.ok !== true) {
      this.status.lastError = body.message ?? body.code ?? "The bridge failed.";
      this.status.lastErrorCode = body.code ?? null;
      if (body.code === "not_authenticated" || body.code === "auth_expired") {
        this.status.authenticated = false;
        this.status.authCode = body.code;
        this.status.state = "error";
        this.status.detail = this.status.lastError;
      }
      this.onChange();
      return {
        ok: false,
        error: body.code,
        message: body.message,
        latencyMs,
        retryAfterMs: body.retryAfterMs ?? null,
        // A skipped request never reached Claude, so it cost nothing and should
        // not be counted as a failed generation.
        skipped: body.skipped === true,
      };
    }

    this.status.lastError = null;
    this.status.lastErrorCode = null;
    // A success is what clears the hold, which is the whole point of adaptive
    // recovery: the wait shortens the moment things work again.
    this.noteBackoff(null);
    if (this.status.state !== "connected") {
      this.status.state = "connected";
      this.status.detail = "Ready. The Claude worker is warm.";
    }
    this.onChange();

    return {
      ok: true,
      text: body.text ?? "",
      latencyMs,
      queueDelayMs: body.timings?.queueDelayMs ?? null,
      timeToFirstTokenMs: body.timings?.timeToFirstTokenMs ?? null,
      usage: {
        inputTokens: body.usage?.inputTokens ?? null,
        outputTokens: body.usage?.outputTokens ?? null,
        cacheReadTokens: body.usage?.cacheReadTokens ?? null,
        cacheCreationTokens: body.usage?.cacheCreationTokens ?? null,
        costUsd: body.usage?.costUsd ?? null,
        exact: true,
      },
      sessionId: body.sessionId ?? null,
      turnsInSession: body.turnsInSession ?? null,
      contextTokens: body.contextTokens ?? null,
    };
  }

  /** Pulls the bridge's measured numbers into the status the panel renders. */
  async refreshMetrics(): Promise<BridgeMetrics> {
    const response = await this.request("/metrics", "GET");
    if (!response.ok || !response.json) return this.status.metrics;
    const body = response.json as {
      worker?: Record<string, unknown>;
      events?: Record<string, number>;
    };
    const worker = (body.worker ?? {}) as Record<string, unknown>;
    const events = body.events ?? {};
    const percentile = (key: string, field: "p50" | "p95"): number | null => {
      const block = worker[key] as Record<string, number | null> | undefined;
      const value = block?.[field];
      return typeof value === "number" ? value : null;
    };
    const count = (key: string): number =>
      typeof worker[key] === "number" ? (worker[key] as number) : 0;

    this.status.metrics = {
      jobs: count("jobs"),
      failures: count("failures"),
      byCode: (worker.byCode as Record<string, number>) ?? {},
      workerStarts: count("starts"),
      workerRestarts: count("restarts"),
      workerCrashes: count("crashes"),
      idleRecycles: count("idleRecycles"),
      conversationResets: count("resets"),
      queueHighWater: count("queueHighWater"),
      rateLimitEvents: events.rateLimited ?? 0,
      usageExhaustedEvents: events.usageExhausted ?? 0,
      overloadedEvents: events.overloaded ?? 0,
      networkEvents: events.network ?? 0,
      authEvents: events.auth ?? 0,
      startupMsP50: percentile("startupMs", "p50"),
      latencyP50: percentile("generationMs", "p50"),
      latencyP95: percentile("generationMs", "p95"),
      queueDelayP50: percentile("queueDelayMs", "p50"),
      firstTokenP50: percentile("timeToFirstTokenMs", "p50"),
      averageInputTokens:
        typeof worker.averagePromptTokens === "number"
          ? worker.averagePromptTokens
          : typeof worker.averageInputTokens === "number"
            ? worker.averageInputTokens
            : null,
      averageOutputTokens:
        typeof worker.averageOutputTokens === "number" ? worker.averageOutputTokens : null,
      costUsd: typeof worker.costUsd === "number" ? worker.costUsd : null,
    };
    this.onChange();
    return this.status.metrics;
  }

  destroy(): void {
    if (this.child && this.owned) {
      try {
        this.child.stdin?.end();
      } catch {
        // Already gone.
      }
      this.child.kill();
    }
    this.child = null;
  }
}

/**
 * Failure classes that should stop auto mode rather than let it keep spending
 * requests that are certain to be refused.
 */
const HOLDING_CODES = new Set([
  "rate_limited",
  "usage_exhausted",
  "not_authenticated",
  "auth_expired",
  "not_installed",
  "model_unavailable",
]);

/** Encrypts a manual bridge token at rest, or refuses to store it at all. */
export function protectToken(token: string): string | null {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.encryptString(token).toString("base64");
  } catch {
    return null;
  }
}

export function revealToken(stored: string | null): string | null {
  if (!stored) return null;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.decryptString(Buffer.from(stored, "base64"));
  } catch {
    return null;
  }
}

/** Whether an OS keystore exists to encrypt a manual token with. */
export const keystoreAvailable = (): boolean => {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
};

export const newRequestId = (): string => randomUUID();

/** Whether this installation shipped the bridge script at all. */
export const bridgeScriptPresent = (): boolean => scriptPath() !== null;
