/**
 * What went wrong, and what to do about it.
 *
 * "Claude error" tells nobody anything, and a fixed 60-second sleep after every
 * failure is a guess dressed up as a policy. Everything here exists so the rest
 * of the bridge can answer two questions precisely: which failure is this, and
 * how long should we wait before trying again.
 *
 * The recovery clock is only ever authoritative when Claude Code actually told
 * us when the window resets. When it did not, we back off — we never invent a
 * reset time and present it as one.
 */

/**
 * Failure classes. Each maps to a distinct recovery behaviour; none of them is
 * a catch-all that quietly hides a different problem.
 *
 *   rate_limited       short-term throttling; the window reopens on its own
 *   usage_exhausted    the plan's allowance is spent; a long wait, or none
 *   overloaded         Anthropic capacity, not us; retry soon and often
 *   network            the machine could not reach the API at all
 *   not_authenticated  the CLI was never signed in
 *   auth_expired       it was, and the session can no longer be refreshed
 *   timeout            the generation ran past its deadline
 *   malformed_response the CLI said something we cannot parse
 *   worker_crashed     the persistent process died mid-request
 *   not_installed      no Claude Code CLI on this machine
 *   model_unavailable  the requested model was refused
 *   invalid_request    we sent something wrong; retrying cannot help
 *   empty_response     a clean run that produced no text
 *   queue_full         the bridge is shedding load on purpose
 *   cancelled          someone asked us to stop
 */
export const FAILURES = {
  rate_limited: { retryable: true, base: 5_000, cap: 300_000, holdsScheduler: true },
  usage_exhausted: { retryable: true, base: 60_000, cap: 1_800_000, holdsScheduler: true },
  overloaded: { retryable: true, base: 2_000, cap: 60_000, holdsScheduler: false },
  network: { retryable: true, base: 1_000, cap: 30_000, holdsScheduler: false },
  not_authenticated: { retryable: false, base: 0, cap: 0, holdsScheduler: true },
  auth_expired: { retryable: false, base: 0, cap: 0, holdsScheduler: true },
  timeout: { retryable: true, base: 1_000, cap: 15_000, holdsScheduler: false },
  malformed_response: { retryable: true, base: 1_000, cap: 10_000, holdsScheduler: false },
  worker_crashed: { retryable: true, base: 500, cap: 20_000, holdsScheduler: false },
  not_installed: { retryable: false, base: 0, cap: 0, holdsScheduler: true },
  model_unavailable: { retryable: false, base: 0, cap: 0, holdsScheduler: true },
  invalid_request: { retryable: false, base: 0, cap: 0, holdsScheduler: false },
  empty_response: { retryable: true, base: 500, cap: 5_000, holdsScheduler: false },
  queue_full: { retryable: true, base: 500, cap: 5_000, holdsScheduler: false },
  cancelled: { retryable: false, base: 0, cap: 0, holdsScheduler: false },
};

/** Human sentences. Each one names the thing to do next. */
const MESSAGES = {
  rate_limited: "Claude is rate limiting us. Waiting for the window to reopen.",
  usage_exhausted: "This Claude plan's usage allowance is spent for now.",
  overloaded: "Claude is over capacity right now.",
  network: "Could not reach the Claude API from this machine.",
  not_authenticated: "Claude Code is not signed in.",
  auth_expired: "The Claude Code sign-in expired and could not be refreshed.",
  timeout: "Claude did not finish in time.",
  malformed_response: "Claude Code returned something the bridge could not read.",
  worker_crashed: "The Claude worker process stopped during the request.",
  not_installed: "Claude Code CLI was not found on this machine.",
  model_unavailable: "That model is not available on this account.",
  invalid_request: "The bridge was asked for something it cannot do.",
  empty_response: "Claude returned an empty message.",
  queue_full: "The bridge queue is full.",
  cancelled: "The request was cancelled.",
};

export function describe(code) {
  return MESSAGES[code] ?? "The bridge failed for an unknown reason.";
}

export function holdsScheduler(code) {
  return FAILURES[code]?.holdsScheduler === true;
}

// --- authoritative reset times ----------------------------------------------

/**
 * Pulls a reset time out of the CLI's own words, and only out of its own words.
 *
 * Claude Code's usage-limit message carries a unix timestamp after a pipe —
 * "Claude AI usage limit reached|1735689600" — which is authoritative. So is an
 * explicit "retry after N seconds" or an ISO instant. Anything vaguer ("try
 * again later", "resets at 3pm" with no zone) is deliberately ignored: a made-up
 * clock that looks precise is worse than saying we do not know.
 *
 * @returns epoch ms, or null when nothing authoritative was said.
 */
export function readResetAt(text, payload = null) {
  const now = Date.now();

  // Structured fields first — the CLI's envelope beats prose every time.
  for (const key of ["rate_limit_reset", "resetsAt", "resets_at", "retry_after_ms", "retryAfterMs"]) {
    const value = payload?.[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      if (key.startsWith("retry_after") || key.startsWith("retryAfter")) return now + value;
      return normaliseEpoch(value, now);
    }
  }
  const retryAfterSeconds = payload?.retry_after ?? payload?.retryAfter;
  if (typeof retryAfterSeconds === "number" && Number.isFinite(retryAfterSeconds)) {
    return now + retryAfterSeconds * 1000;
  }

  if (typeof text !== "string" || text === "") return null;

  // "usage limit reached|1735689600"
  const piped = /usage limit reached\|(\d{9,13})/i.exec(text);
  if (piped) return normaliseEpoch(Number(piped[1]), now);

  // "retry after 42 seconds" / "try again in 42s"
  const seconds = /(?:retry after|try again in)\s+(\d+)\s*(?:s\b|sec|seconds)/i.exec(text);
  if (seconds) return now + Number(seconds[1]) * 1000;

  const minutes = /(?:retry after|try again in)\s+(\d+)\s*(?:m\b|min|minutes)/i.exec(text);
  if (minutes) return now + Number(minutes[1]) * 60_000;

  // A full ISO 8601 instant, which carries its own zone.
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/.exec(text);
  if (iso) {
    const at = Date.parse(iso[1]);
    if (Number.isFinite(at) && at > now) return at;
  }

  return null;
}

/** Seconds or milliseconds, whichever the number obviously is. */
function normaliseEpoch(value, now) {
  const ms = value < 1e11 ? value * 1000 : value;
  return ms > now ? ms : null;
}

// --- classification ----------------------------------------------------------

/**
 * Turns a Claude Code result envelope into a failure class.
 *
 * `api_error_status` is the strongest signal the CLI gives us — a real HTTP
 * status from the API — so it is read before any prose matching.
 */
export function classifyResult(payload) {
  const text = typeof payload?.result === "string" ? payload.result : "";
  const status = payload?.api_error_status;

  if (typeof status === "number") {
    if (status === 401 || status === 403) return finish(authClass(text), text, payload);
    if (status === 429) {
      return finish(/usage limit/i.test(text) ? "usage_exhausted" : "rate_limited", text, payload);
    }
    if (status === 529) return finish("overloaded", text, payload);
    if (status === 400 || status === 404 || status === 422) {
      return finish(/model/i.test(text) ? "model_unavailable" : "invalid_request", text, payload);
    }
    if (status >= 500) return finish("overloaded", text, payload);
  }

  return finish(classifyText(text), text, payload);
}

/** Same taxonomy, applied to a raw error string (spawn failures, stderr). */
export function classifyText(text) {
  const lower = typeof text === "string" ? text.toLowerCase() : "";

  if (lower === "") return "malformed_response";

  if (/enoent|not recognized|command not found|could not be started/.test(lower)) {
    return "not_installed";
  }
  if (/oauth session expired|session expired|could not be refreshed|token (has )?expired|refresh token/.test(lower)) {
    return "auth_expired";
  }
  if (/failed to authenticate|not authenticated|unauthorized|invalid api key|claude auth login|please sign in|log ?in to claude/.test(lower)) {
    return authClass(text);
  }
  if (/usage limit|out of credits|credit balance|insufficient (credit|balance|quota)|allowance|upgrade your plan/.test(lower)) {
    return "usage_exhausted";
  }
  if (/rate limit|too many requests|slow down/.test(lower)) return "rate_limited";
  if (/overloaded|capacity|temporarily unavailable|service unavailable|try again later/.test(lower)) {
    return "overloaded";
  }
  if (/enotfound|econnrefused|econnreset|etimedout|eai_again|socket hang up|network|fetch failed|dns/.test(lower)) {
    return "network";
  }
  if (/timed? ?out|deadline/.test(lower)) return "timeout";
  if (/model .*(not|un)available|unknown model|no such model/.test(lower)) return "model_unavailable";

  return "malformed_response";
}

/**
 * "Never signed in" and "signed in, but the session died" need different words:
 * one asks for a first login, the other for a re-login.
 */
function authClass(text) {
  const lower = typeof text === "string" ? text.toLowerCase() : "";
  return /expired|refresh/.test(lower) ? "auth_expired" : "not_authenticated";
}

function finish(code, text, payload) {
  const known = FAILURES[code] ? code : "malformed_response";
  return {
    code: known,
    // Claude's own sentence when it wrote one; ours when it did not.
    message: text && text.trim() ? text.trim() : describe(known),
    resetAt: readResetAt(text, payload),
    retryable: FAILURES[known].retryable,
    holdsScheduler: FAILURES[known].holdsScheduler,
  };
}

// --- backoff -----------------------------------------------------------------

/**
 * Exponential backoff with full jitter, per failure class, and an authoritative
 * reset time whenever one was actually given.
 *
 * Full jitter rather than fixed steps: several restarts of this bridge should
 * not line up and retry in the same millisecond.
 */
export class Backoff {
  constructor(now = () => Date.now()) {
    this.now = now;
    this.reset();
  }

  reset() {
    this.attempts = 0;
    this.code = null;
    this.until = null;
    this.authoritative = false;
    this.lastMessage = null;
  }

  /** True while we are deliberately not sending anything. */
  get active() {
    return this.until !== null && this.until > this.now();
  }

  get remainingMs() {
    return this.active ? this.until - this.now() : 0;
  }

  /**
   * Records a failure and returns when the next attempt may go out.
   * @returns {{ untilMs: number, waitMs: number, authoritative: boolean }}
   */
  fail(code, resetAt = null, message = null) {
    const policy = FAILURES[code] ?? FAILURES.malformed_response;
    this.code = code;
    this.lastMessage = message;

    // A reset time Claude actually gave us wins outright, and does not consume
    // an exponential attempt: it is not a guess that needs escalating.
    if (typeof resetAt === "number" && resetAt > this.now()) {
      this.until = resetAt + Math.floor(Math.random() * 5_000);
      this.authoritative = true;
      return { untilMs: this.until, waitMs: this.until - this.now(), authoritative: true };
    }

    this.authoritative = false;

    if (!policy.retryable) {
      // Nothing to wait for: this needs a person, not a timer.
      this.until = null;
      this.attempts += 1;
      return { untilMs: 0, waitMs: 0, authoritative: false };
    }

    this.attempts += 1;
    const ceiling = Math.min(policy.cap, policy.base * 2 ** (this.attempts - 1));
    const wait = Math.floor(Math.random() * ceiling) + Math.min(policy.base, 250);
    this.until = this.now() + wait;
    return { untilMs: this.until, waitMs: wait, authoritative: false };
  }

  /** A success clears the whole thing — that is the point of adaptive. */
  succeed() {
    this.reset();
  }

  snapshot() {
    return {
      active: this.active,
      code: this.code,
      attempts: this.attempts,
      until: this.until,
      remainingMs: this.remainingMs,
      authoritative: this.authoritative,
      message: this.lastMessage,
    };
  }
}
