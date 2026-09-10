# Chatter Redesign

The architecture pass that followed [CHATTER_FORENSICS.md](CHATTER_FORENSICS.md).
Numbers here come from the pipeline checks, the fake-model replays of the two
forensic recordings, and a real-model benchmark on a segment of the yonnajay
recording. Regressions and open problems are listed at the end, not hidden.

- Date: 2026-09-09 · repo at `933f37e` plus this working tree
- Model: `claude-sonnet-5` via the Claude Code bridge (unchanged)

---

## 1. Files changed

**Rewritten**: `bot.ts` (scheduler: ingest / generate / dispatch, room send
clock, epochs), `room.ts` (id-keyed lines, claims, echo verification, delta and
snapshot API), `plan.ts` (room warrant, batch planner), `knowledge.ts` (verbatim
runtime prompt, no compressor), `metrics.ts` (tokens by kind, batch cost),
`providers/manager.ts` (`generateBatch`, exact token accounting), `recorder.ts`
(batch / invalidated / integrity / hold events).

**New**: `candidates.ts` (buffer + invalidation), `generation.ts` (batch prompt
+ JSON parser), `knowledge/RUNTIME_CORE.md`, `knowledge/communities/{default,kaicenat}.md`,
`knowledge/profiles/generic.json`, `scripts/lib/replay-harness.cjs`,
`scripts/replay-session.cjs`, `scripts/test-pipeline.cjs`,
`scripts/bench-chatter.cjs`, `scripts/make-fixtures.cjs` + two synthetic fixtures.

**Edited**: `views.ts` (fiber-backed identity in `readChat`, equality in
`confirmLanded`, `gateWaitMs`, `resetComposer`), `providers/bridge.ts` and
`providers/types.ts` (session fields, cache tokens, `--workers 1`, effort / lean
flags), `bridge/worker.mjs` (keepConversation / resetBefore, turnsInSession,
contextTokens, per-turn cost from the cumulative total, effort, lean prompt),
`bridge/server.mjs`, `store.ts`, `shared/types.ts`, `index.ts`, `preload`,
`renderer.ts`, `index.html`, `profiles.ts` (channel-first selection),
`package.json`, `ARCHITECTURE.md`, `CHAT_ENGINE.md`, `knowledge/README.md`,
the three profile JSONs (`match.channels`).

**Deleted**: `scripts/simulate.cjs`, `simulate-timing.cjs`, `simulate-behaviour.cjs`
(they tested the per-message architecture); replaced by `test-pipeline.cjs`.

---

## 2. Old architecture

One tick per 250–2000 ms per account or per room. Each tick scraped the DOM,
deduplicated by `author + text`, scored an "opportunity", picked one persona,
built one plan, sent an 11,420-char compiled brief plus a 2–3k-char user block
(the same six lines printed twice) to a fresh model conversation, asked the
model whether a viewer would type, parsed one line, ran seven post-gates, and
posted. Bridge mode cleared the conversation after every call. Measured on the
yonnajay recording: **4.36 model calls per sent message, 24.7% `(nothing)`,
32% post-gate drops, 17.5% blocked sends, 1.1 sent/min on a 1–2 s setting.**

## 3. New architecture

```
ingest     readChat() ── fiber props: id, timestamp, login, badges ──▶ Room (id-keyed)
           own lines ── pending claim? ──▶ verified | mismatch (integrity) | unclaimed
           buffer.prune() every tick ──▶ invalidations by reason

generate   buffer valid ≤ refillDepth and room allows
           eligiblePersonas ──▶ buildBatch (4–8 plans, distinct anchors, ≤1 question)
           snapshot (fresh epoch) or delta since modelSeenSeq ──▶ ONE model call
           JSON {candidates:[{planId,text}]} ──▶ intake gates ──▶ buffer

dispatch   room send clock: nextDispatchAt = dispatch start + min + rand(max−min)
           buffer.pick() ──▶ safety nets ──▶ claim ──▶ inject (read-back before Enter)
           confirmLanded (equality) ──▶ room echo verification
```

The application owns timing, selection, eligibility, Twitch limits, room and
stream state, identity, history, facts, questions, coverage, personas,
freshness, invalidation, duplicates, and whether generation is warranted. The
model returns one Twitch line per plan and nothing else.

## 4. Exact batch structure

Request (user block; the system block is `RUNTIME_CORE.md` + community notes):

```
[since last batch, oldest first]            ← or [room: <channel>, recent chat …] on a fresh epoch
author: text
author [streamer]: text
author [ours]: text
(N older lines skipped)                     ← when the delta exceeds 40 lines

stream: "title" · category
chat: steady, reaction spike
streamer established (never ask, never contradict): location = italy
already asked, unanswered (do not re-ask): "where the mods at"

your accounts' recent lines (do not repeat their words or shape):
login: text

channel emotes that exist here: yonnajW, yonnajLove (never any other emote code)
words that fit only if one genuinely does; plain language is just as good:   ← ~half of batches
- `W`: Win. Approval …

plans (one message each):
p1k · as amberyourfav · react — a viewer said "the lighting is way better" · 2 words · lowercase, no punctuation, no emoji, not a question
p1l · as chronic_redux · reflex to the moment, no thought · one word · ALL CAPS, no emoji, not a question
p1m · as n0tv1l4hxx · reply to yk_kaseyy: "good" (no @) · 3 words · lowercase, one trailing emoji ok
…

Return JSON only, no prose: {"candidates":[{"planId":"…","text":"…"}]} with one entry per plan, text exactly as it would appear in chat.
```

Reply: `{"candidates":[{"planId":"p1k","text":"lighting way better"},…]}`.
The parser tolerates fences and prose around the JSON, ignores unknown plan
ids, strips wrapping quotes, caps at 500 chars, and counts a decline as
`declined` (zero in every run).

Batch size: `clamp(ceil((p95 + 1 s) / mean interval) + refillDepth, 4, 8)`,
capped by the freshness budget (40 s / mean interval) and by twice the
eligible roster; at long intervals the floor drops to 2.

## 5. Candidate buffer

Every candidate carries its plan, text, intent, the room cursor, decisive
version and grounding version it was written against, and `expiresAt` from
its freshness class: reflex/echo 8 s, reaction/reply 25 s, observation/question
60 s, plain 90 s. Refill starts when the valid depth falls to `refillDepth`
(2, or enough to cover one p95 model call at the configured cadence; 1 at
long intervals). Dispatch takes the candidate whose account can send, preferring
the act the phase wants (reflexes in a spike, observations in elaboration,
replies otherwise) and whichever expires soonest. A failed candidate never
triggers a model call by itself.

## 6. Invalidation

Checked every tick, in order: expired · account signed out · grounding
changed (questions, streamer-directed, streamer-anchored) · moment passed (a
decisive line and a reflex older than 3 s or a reaction older than 12 s) ·
anchor deleted · question answered by the ledger or asked by a viewer
(concept + word overlap) · stale context (informative real lines since the
plan: reply 6, observation/reaction 10, question 12, plain 16) · duplicate
against the room · unknown channel emote. Low-information lines never
invalidate anything on their own. Every invalidation is counted by reason and
written to the recording.

## 7. Strict versus adaptive cadence

One room send clock; no per-account timers. `minInterval`–`maxInterval` is the
gap between any two of our messages. Each account keeps its own cooldown
(`min × (signedIn − 1)`, 2–30 s), its 18-per-30 s budget and its slow-mode
cooldown.

- **Adaptive** generates and dispatches only while `assessRoom()` is active
  (a real line within 45 s, the streamer within 60 s, a spike or elaboration)
  and nothing holds (room already reacted; our share > 85%; nothing new since
  our last message for at least 45 s, then one message breaks the silence).
- **Strict** treats the interval as a target whenever an account can
  legitimately send. Only `minChatters`, Twitch's limits, a provider hold or a
  send-integrity failure prevent it; every missed slot is counted with its
  reason.

## 8. Session epochs

Bridge only. `keepConversation` keeps the worker's conversation between
batches; the bot tracks `modelSeenSeq` and sends deltas. A reset (`/clear`
before the turn, then a snapshot of the last fourteen lines and the state) is
requested when the model read ≥ 24k context tokens on the last turn, after 40
turns, when the channel changes, or when the knowledge files change (the worker
restarts). A reply with `turnsInSession: 1` that was not requested means the
worker restarted; the next request opens with a snapshot. `--no-session-persistence`
stays on; nothing is recovered from Claude Code's session files. Direct mode
has no conversation: every request is a snapshot.

## 9. Runtime prompt size

| | Before | After |
|---|---:|---:|
| system prompt | 11,420 chars (compiled, ~2.9k est. tokens) | 3,876 chars (verbatim, ~0.97k est. tokens) |
| user block | 1,950–3,200 chars for one message | 1,200–2,600 chars for a batch of 4–8 |
| real prompt per model call (CLI) | 6,339 tokens for one message | ~11.7–12.1k tokens for a batch (10.4–10.9k of them cache reads of the running conversation) |
| real prompt tokens per **sent** message | 6,339 × 4.36 = 27.6k | 2.9–4.2k (real benchmark) |

## 10. Replay results (fake model, fake Twitch, virtual clock)

Fake model: p50 1.5 s, p95 ≈ 2.7 s (the forensic baseline), combinatorial
vocabulary, always returns one line per plan. Fake Twitch: 300–800 ms send,
faithful echo. The recordings' own long dead stretches are replayed as they
were (`minChatters` holds them), so "per active minute" divides by the minutes
in which real people were present.

| | baseline (recorded) | yonnajay strict 1–2 s | yonnajay adaptive 1–2 s | firemkr strict 1–2 s | firemkr adaptive 1–2 s | yonnajay adaptive 8–20 s |
|---|---:|---:|---:|---:|---:|---:|
| model calls | 388 | 640 | 158 | 445 | 60 | 115 |
| sent | 89 | 1,326 | 448 | 770 | 121 | 100 |
| **calls per sent** | **4.36** | **0.48** | **0.35** | **0.58** | **0.50** | 1.15 |
| sends per call | 0.23 | 2.08 | 2.85 | 1.73 | 2.02 | 0.87 |
| valid candidates per call | — | 5.79 | 5.85 | 5.52 | 5.30 | 2.0 |
| `(nothing)` | 24.7% | 0 | 0 | 0 | 0 | 0 |
| intake / post-gate drops | 32% | 3.1% | 2.4% | 3.2% | 2.8% | 0% |
| invalidated (of valid) | — | 64% | 51% | 69% | 60% | 55% |
| blocked sends | 17.5% | 0 (fake composer) | 0 | 0 | 0 | 0 |
| sent per active minute | 2.3 | 35.0 | 11.8 | 34.8 | 5.5 | 2.6 |
| gap p10 / p50 / p90 (s) | 0.8 / 2.4 / 17.5 | 1.25 / 1.75 / 2.25 | 1.25 / 1.75 / 6.5 | 1.25 / 1.75 / 2.25 | 1.25 / 1.75 / 46 | 10 / 16.8 / 66 |
| gaps inside the interval | — | 98% | 87% | 98% | 73% | 81% |
| latency p50 / p95 (ms) | 1,523 / 2,683 | 1,503 / 3,008 | 1,531 / 2,976 | 1,478 / 3,002 | 1,645 / 3,126 | 1,589 / 3,136 |
| candidate age at send | — | 5.3 s | 8.6 s | 5.7 s | 14.5 s | 13.9 s |
| starvation (empty buffer at a slot) | — | 61 | 120 | 63 | 55 | 156 |
| modelled cost per sent | $0.035 | $0.0033 | $0.0024 | $0.0037 | $0.0026 | $0.0055 |

Invalidation is dominated by `duplicate` (someone, often one of our own
accounts, said it within the exact-match window) and `already-asked`. With the
fake model's vocabulary that is largely a property of the fake; the real-model
benchmark below shows 34–41% invalidation with the same dominant reason, so the
duplicate gate is doing real work at a 1–2 s cadence with six to nine accounts
drawing from one room.

At a long interval (8–20 s) batching does not pay: candidates outlive their
freshness in a busy room, the batch drops to two, and calls per sent settles
near one. That is the honest floor for slow cadences; it is still 3.8× better
than the baseline.

## 11. Real-model benchmark

`scripts/bench-chatter.cjs` on the yonnajay recording, minute 1 to 3.5 (152
real lines), six accounts, strict 1–2 s, real time, real `claude-sonnet-5`
through the project's own worker, fake Twitch with a faithful echo. Cost is
recomputed from token counts at Sonnet list prices ($3 / $3.75 / $0.30 / $15
per million for input / cache write / cache read / output), because the CLI's
`total_cost_usd` is cumulative over a persistent session (the worker now
reports the per-turn delta; the bench ran before that fix).

| effort / lean | calls | sent | sent/min | **calls per sent** | sends per call | valid per call | invalidated | intake drops | latency p50 / p95 | output tok / call | prompt tok / call (cache read) | tokens per sent | cost per sent | gap p50 / p90 | inside interval | starvation |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **low + lean** (default) | 30 | 86 | 34.4 | **0.35** | 2.9 | 4.6 | 34% | 6% | 1.86 / 2.42 s | 120 | 12,076 (10,863) | 4,213 | $0.0034 | 1.84 / 2.37 s | 97% | 10 |
| low | 24 | 92 | 36.8 | 0.26 | 4.0 | 6.0 | 32% | 1% | 2.08 / 3.90 s | 142 | 11,755 (10,385) | 2,939 | $0.0026 | 1.68 / 2.15 s | 100% | 8 |
| default + lean | 17 | 79 | 31.6 | 0.22 | 4.9 | 7.6 | 34% | 4% | 8.02 / 12.95 s | 646 | 12,422 (10,437) | 2,516 | $0.0041 | 1.79 / 2.37 s | 94% | 53 |
| default | 18 | 75 | 30.0 | 0.24 | 4.2 | 7.8 | 38% | 1% | 6.61 / 13.29 s | 662 | 12,431 (10,546) | 2,983 | $0.0048 | 1.71 / 2.59 s | 92% | 73 |

Realism proxies were statistically indistinguishable across the four:
one-word 21–24%, three words or fewer 71–75%, caps 11–23%, distinct texts
99–100%, `(nothing)` 0, JSON failures 0. Samples from the default-effort runs
("yeah pretty quiet", "silky here too", "how long you known silky") read the
same as from `low` ("whos silky", "silky just sitting there quiet", "title
says tap in yeah"); both used only names that were in the room material.

**Decision: `--effort low`, lean system prompt on.** The CLI default spends
5× the output tokens per call (≈650 against ≈130, which is reasoning, not
chat) for p50 latency of 6.6–8.0 s against 1.9–2.1 s, and the slower model
starves the buffer five to seven times as often at a 1–2 s cadence. Between
`lean` on and off the token difference is inside the noise (the system prompt
is already small), but lean's p95 was 2.4 s against 3.9 s and it removes
coding-agent text from a chat prompt, so it stays on. Both are settings
(`bridgeEffort`, `bridgeLeanSystemPrompt`).

Against the forensic baseline on the same channel: calls per sent
**4.36 → 0.26–0.35**, `(nothing)` **24.7% → 0**, post-generation rejection
**32% → 1–6%** at intake (invalidation of buffered candidates, a different
population, runs 32–38%), sent per minute during an active stretch
**≈2.3 → 30–37**, gap p50 **2.4 s → 1.7–1.8 s** with 92–100% of gaps inside
the configured interval, latency p50 **1.5 s → 1.9 s** (a batch of six is a
longer reply), prompt tokens per sent message **≈27.6k → 2.9–4.2k**, cost per
sent message **≈$0.035 → ≈$0.003**.

Not measured here: real Twitch composer behaviour under the new dispatcher
(the bench's composer is fake and never blocks), and integrity errors on a
live channel. Both are exercised only by the fixture test and the previous
live sessions.

## 12. Pipeline checks

`npm run test:pipeline`: 61 checks, all passing — identity, echo verification,
parsing, planning, invalidation, knowledge, profiles, strict cadence on a
virtual clock (one dispatch per 1–2 s, several sends per call), glued composer
caught on every occurrence, adaptive quiet in a dead room. `npm run test:send`
(Electron, fixture chat page): 39 checks, all passing, including the equality
form of `confirmLanded`. `npm run test:bridge:resilience`: 54 checks passing
(the default one-turn-per-request path is unchanged for one-off requests).

---

## 13. Remaining realism issues

1. **Duplicates at high cadence.** With nine accounts at 1–2 s, 47% of fake
   candidates and about a third of real ones die as duplicates of something
   said within the last 90 s. The gate is right; the planner could hand the
   model an explicit "not these words" list per account, which it does only
   for the last six of our lines.
2. **Question suppression is blunt.** One question per batch, none while
   viewers have open questions (three times in four), none within eight of our
   own lines: realised question rate 5.8–10% in replays against a 4.8%
   corpus reference (the fake model over-asks; the real benchmark showed 0–2%).
3. **Community notes for `yonnajay` do not exist.** The channel runs on the
   conservative default; the real benchmark still used the room's own names
   (silky, yonna) correctly because they are in the room material. A recorded
   session appended to a channel profile would calibrate lengths and casing.
4. **Strict cadence in a dead room** asks the model for variety about nothing.
   Output narrows (one-word share 15%, "topic fixation" warnings); the
   operator chose it and it is reported.
5. **Emoji rate is low** in the real runs (1–5% against 8–12% reference). The
   plan asks for an emoji rarely and the model obeys; the prior's 8% may be
   right for this room, or not, until measured.
6. **No streamer audio.** Unchanged from before: on a channel where the
   streamer talks but rarely types, grounding is title, category and viewers.

## 14. Remaining engineering risks

1. **Identity depends on React internals.** `readChat()` reads `message.id`,
   `timestamp`, `user.userLogin` from fiber props. A Twitch redesign silently
   drops the room to `author + text` identity (fails safe; echo verification
   loses precision). Anonymous IRC read would remove the dependency.
2. **Persistent-session cost accounting** relies on the CLI's cumulative
   `total_cost_usd`; the worker reports the per-turn delta and resets on
   `conversation_reset`. A CLI change to per-turn reporting would double-count
   nothing but would make the first turn after a reset read as the whole.
3. **`--exclude-dynamic-system-prompt-sections`** saved only ~500 prompt
   tokens per call now that the system prompt is small; kept on by default
   because it removes coding-agent text from a chat prompt, but it is a CLI
   flag whose behaviour can change.
4. **Long dead stretches** in a recording are replayed as holds; the replay's
   per-active-minute figures divide by the recorded activity, not by the
   configured span.
5. **Real Twitch composer** is exercised only by the fixture test and the
   earlier live sessions; the equality form of `confirmLanded` has not yet been
   watched on a live channel with the new dispatcher's 1.5 s composer budget.
6. **Worker restart mid-epoch** re-sends a snapshot on the next request, but
   the batch that hit the fresh worker went out with only a delta; one batch
   of slightly under-informed candidates per restart.
