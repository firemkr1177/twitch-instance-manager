# Local Claude bridge

A small local service that turns one generation request into one turn of a
Claude Code conversation, using only documented Claude Code interfaces.

```
Twitch chatter -> local bridge -> persistent Claude worker -> generation
```

```
server.mjs     transport, auth surface, backoff gate, metrics, request log
worker.mjs     the long-lived `claude` process, the queue, restarts, resets
failures.mjs   failure taxonomy, authoritative reset times, backoff policy
```

## What Claude Code actually supports

Everything below was verified against the CLI on this machine
(`claude 2.1.252` / `2.1.260`), not inferred from documentation.

| Need | Supported mechanism | Verified |
| --- | --- | --- |
| One process, many requests | `--print --input-format stream-json --output-format stream-json --verbose`; newline-delimited user messages on stdin, one `result` envelope per turn | yes |
| Reset the conversation without restarting | send `/clear` as a user message; the CLI emits `system:conversation_reset` and a new `session_id` | yes |
| Readiness without spending tokens | the CLI emits nothing until the first stdin message, so a leading `/clear` is the probe: it forces full startup, reports back, costs `0` tokens and makes no API call | yes |
| Cancel a running generation | `{"type":"control_request","request":{"subtype":"interrupt"}}` on stdin, answered with a `control_response` | yes |
| Time to first token | `--include-partial-messages` emits `stream_event` chunks | flag accepted; deltas need a live account |
| A fixed, cacheable system prompt | `--system-prompt-file <path>` | yes |
| No tools at all | `--tools ""` — `system:init` then reports `tools: []` | yes |
| Exact token counts | the `result` envelope carries `usage.input_tokens`, `output_tokens`, `cache_read_input_tokens`, `total_cost_usd` | yes |
| Ask whether it is signed in | `claude auth status --json` → `{loggedIn, authMethod, apiProvider}` | yes |
| Sign in | `claude auth login` (browser OAuth, needs a console) | yes |
| Name the failure | the `result` envelope carries `api_error_status` (a real HTTP status), `terminal_reason` and Claude's own message | yes |

### What is not supported

- **A programmatic sign-in.** `claude auth login` drives a browser OAuth round
  trip and needs a terminal. The bridge opens one and re-checks afterwards; it
  never implements, proxies or observes the flow, and never reads the credential
  store. `claude setup-token` is the same shape.
- **A reset time when Claude did not give one.** Some refusals carry a unix
  timestamp (`Claude AI usage limit reached|1735689600`) or an explicit
  retry-after. Most do not. When one is present it is used verbatim; when it is
  not, the bridge backs off exponentially and says the wait is a guess rather
  than reporting an invented clock.
- **`--system-prompt` as an argument, for a prompt this size.** The community
  brief is ~36k characters and Windows caps a command line at 32,767, so passing
  it in argv fails with `ENAMETOOLONG`. `--system-prompt-file` is used instead.
- **`--bare`.** It is the obvious-looking way to skip hooks and settings, but it
  reads authentication strictly from `ANTHROPIC_API_KEY` or an `apiKeyHelper`
  and never from OAuth — so it cannot use a Claude subscription. The bridge uses
  `--setting-sources=` and `--strict-mcp-config` instead, which isolate the
  worker from user hooks, project settings and MCP servers while leaving the
  normal sign-in in place.
- **Concurrency inside one process.** One conversation, one turn at a time. So
  concurrency means more processes, not more requests down one pipe — which is
  what `WorkerPool` does: it starts a second and third worker only when a
  request would otherwise have waited behind one, and they recycle themselves
  after a minute idle. Idle cost stays one process. `--workers` caps it
  (default 3). Each member is its own conversation, so parallelism never mixes
  two requests' context.

  This matters for per-account pacing: with every account on its own 1–5s
  timer, several generations come due at once, and a single conversation would
  quietly turn the configured interval into "however long a generation takes".
  Measured with the stand-in CLI, three 1.2s generations complete in 1.3s
  rather than 3.6s.

## Warm process, cold conversation

These are different things and the distinction is the point.

A streaming session appends every message to the same conversation, so message
#200 would carry 199 predecessors and cost more than the first. After each
generation the worker sends `/clear`, which resets the context and issues a new
session id while the process stays hot. Each Twitch generation therefore sees
exactly the compact prompt the app built for it and nothing from the chatter
before it. The reset is fired immediately after a result rather than before the
next request, so its cost lands in the idle gap rather than in latency; if the
session id fails to change, the worker restarts rather than quietly accumulating
context.

`test-bridge-resilience.cjs` asserts this by counting: the stand-in CLI reports
how many turns it has seen since its last reset, and every request must see
exactly one.

## Failure classes

Each has its own recovery, because "Claude error" plus a fixed 60-second sleep
is a guess, not a policy.

| Class | Retry | Base / cap | Stops auto mode |
| --- | --- | --- | --- |
| `rate_limited` | yes | 5s / 5m | yes |
| `usage_exhausted` | yes | 60s / 30m | yes |
| `overloaded` | yes | 2s / 60s | no |
| `network` | yes | 1s / 30s | no |
| `timeout` | yes | 1s / 15s | no |
| `malformed_response` | yes | 1s / 10s | no |
| `worker_crashed` | yes | 0.5s / 20s | no |
| `empty_response` | yes | 0.5s / 5s | no |
| `queue_full` | yes | 0.5s / 5s | no |
| `not_authenticated` | no | — | yes |
| `auth_expired` | no | — | yes |
| `not_installed` | no | — | yes |
| `model_unavailable` | no | — | yes |
| `invalid_request` | no | — | no |

Backoff is exponential with full jitter, and one success clears it entirely. An
authoritative reset time overrides the exponential ceiling and does not consume
an attempt. A class that no timer can fix gets no timer: it holds until a person
acts.

While the bridge is holding, `/generate` refuses locally with `skipped: true`
instead of sending a request that is certain to be refused. The app counts those
separately, so the failure rate stays a measure of generation quality rather
than of how often the backoff worked.

## Transport and the bridge token

Two modes.

**Managed** (default). The app spawns the bridge over a local IPC endpoint — a
named pipe on Windows, a Unix domain socket elsewhere — so no TCP port is bound
at all. It mints a 32-byte token per launch and writes it to the child's stdin,
so the secret never reaches disk, never appears in the environment and never
appears in the process table. The app holds stdin open afterwards; losing it is
how the bridge learns the app has gone, and it stops its Claude process rather
than leaving it orphaned.

**Manual.** Someone runs the bridge themselves and pairs the app with the token
it was started with. That token is stored only if the OS can encrypt it
(Electron `safeStorage`: DPAPI on Windows, Keychain on macOS, Secret Service on
Linux). With no keystore available it is kept for the session and has to be
pasted again next time — a bridge secret in a plaintext config file is worse
than re-pairing.

Either way the token is unrelated to Anthropic authentication. Nothing here
reads cookies, copies tokens, touches a keychain or talks to a private endpoint.

## Endpoints

All require `Authorization: Bearer <token>`. A TCP bridge additionally refuses
anything whose remote address is not loopback.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | CLI, auth, worker, backoff, `holding`, event counters |
| `GET` | `/metrics` | startup / generation / queue / first-token percentiles, restarts, token averages |
| `POST` | `/metrics/reset` | zero the counters |
| `POST` | `/generate` | `{requestId, prompt, model?, systemPrompt?, timeoutMs?}` |
| `GET` | `/log` | recent request metadata, truncated, never credentials |
| `GET` | `/auth/status` | `claude auth status`, cached 30s; `?force=1` to bypass |
| `POST` | `/auth/login` | opens a terminal running `claude auth login` |
| `POST` | `/worker/warm` | pay the cold start now, off the critical path |
| `POST` | `/worker/restart` | recycle the Claude process and clear the backoff |

## Running it by hand

```bash
node apps/desktop/bridge/server.mjs --port 8787 --token <secret>
```

Useful flags: `--model`, `--timeout <ms>`, `--queue <n>`, `--idle <ms>` (0
disables the idle recycle), `--claude <path>`, `--system-prompt-file <path>`,
`--no-partial-messages`, `--keep-session-env`, and `BRIDGE_DEBUG=1` for the
worker log on stderr.

## Tests

```bash
npm run test:bridge              # wire protocol, health shape, warm reuse
npm run test:bridge:resilience   # rate limits, crashes, hangs, load shedding
npm run bench:bridge             # old vs new latency, needs a signed-in CLI
```

The resilience suite points the bridge at a stand-in that speaks the same
protocol and can be told to fail in a specific way, so rate limits, crashes and
hangs are tested deterministically instead of being waited for.
