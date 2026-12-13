# ARCHITECTURE

How the Twitch Instance Manager desktop app is put together and what happens at
runtime. Companion document: [CHAT_ENGINE.md](CHAT_ENGINE.md), which covers how
messages are actually written.

---

## 1. What it is

An Electron desktop app that runs up to twelve signed-in Twitch accounts side by
side in one window, plus an **auto mode** that generates and posts chat messages
as those accounts using Claude.

Local first. One npm workspace, `apps/desktop`. The one hosted piece is
optional: `apps/review`, the Chat review page on Vercel behind the **Review
first** switch, where reviewers approve messages before they post (see
apps/review/README.md). With Review first off nothing leaves the PC except
Twitch and Claude traffic.

```
apps/desktop/src/
  main/          Electron main process
    index.ts       window, views, IPC surface, slot switching
    views.ts       Twitch views: layout, chat + emote scrape, stream metadata, message injection
    bot.ts         auto mode: the room, generation and send loops; the room send clock; session epochs
    room.ts        shared model of what chat is doing: id-keyed lines, claims and echo verification,
                   phases, dedup, emotes, social state
    stream.ts      StreamState: title/category/liveness, utterances, the fact ledger, transcript tail
    plan.ts        the room warrant, the local batch planner, surface style, intent derivation
    candidates.ts  the candidate buffer and its invalidation rules
    generation.ts  the batch prompt (snapshot / delta) and the structured reply parser
    personas.ts    login-keyed identity: baseline traits, typing habits, session mood, memory
    profiles.ts    corpus profiles (measured distributions), channel-scoped selection
    knowledge.ts   loads the curated runtime core and community notes verbatim, lexicon retrieval
    metrics.ts     realised distribution of SENT messages, tokens by kind, cost per sent message
    recorder.ts    aligned session recordings (JSONL)
    review.ts      Review first: the link to the Chat review page (apps/review)
    claude.ts      direct provider - a hidden claude.ai session
    store.ts       config.json read/write with per-field validation
    providers/
      types.ts     the provider seam
      manager.ts   chooses direct vs bridge, keeps usage apart
      bridge.ts    local Claude CLI provider over pipe or TCP
  preload/       context-isolated IPC bridge
  renderer/      the app's own UI (header, rail, settings, diagnostics)
  shared/        types, layout constants, partition naming
  scripts/       analyser, replay harness, pipeline checks, real-model benchmark, blind-review export
knowledge/       RUNTIME_CORE.md, communities/, the rich markdown, profiles/ and corpus/ (see CHAT_ENGINE.md)
```

---

## 2. Window architecture

One Electron `BaseWindow` holding stacked `WebContentsView`s:

| View | Content | Purpose |
|---|---|---|
| chrome | the app's own renderer | header, account rail, settings, diagnostics |
| stream | `player.twitch.tv/?channel=...` | video. Has **no chat DOM at all** |
| chat x N | `twitch.tv/popout/<channel>/chat` | one per slot, own session partition |

Bounds are computed from `LAYOUT` in `shared/types.ts` by `streamBounds()` and
`chatBounds()` in `views.ts`. The stream view sits left of the rail; chat views
stack in the rail below the switcher.

Only one chat view is visible at a time - the selected slot. The rest stay
attached and alive so their DOM can still be scraped and typed into.

### User agent

Electron's default UA advertises `Electron/x.y`, and both Twitch and claude.ai
serve an unsupported-browser page to it. It is the same Chromium underneath, so
every session is presented as the Chrome build it actually is
(`Chrome/131.0.0.0`). Set in `views.ts` and `claude.ts`.

---

## 3. Accounts and sessions

Each slot gets its own Electron session partition via `partitionFor(slot)`.
Separate partitions mean separate cookie jars, which is what allows twelve
distinct Twitch logins inside one process.

Slot labels are automatic: Twitch sets a plain `login` cookie alongside its auth
cookie, and `loginNameFor(slot)` in `index.ts` reads it. Nothing asks the user to
type account names.

`ownLogins` (lowercased) is handed to the room on every ingest so the bots never
count each other as chatters, and `slotLogins` maps slot to name so a generated
message can be attributed.

### Slot switching

`Alt+1..9`, `Alt+0`, `Alt+-`, `Alt+=` map to slots 1-12. Plain digits and arrow
keys cannot be used: focus sits inside Twitch's real chat box, where the user
still needs to type and move the caret.

---

## 4. Reading chat

`ViewManager.readChat(limit)` runs a page script in the selected chat view.

It is sourced from a **chat** view, never the stream view - `player.twitch.tv`
has no chat DOM, so an earlier version that read from the stream always came back
empty.

### Identity comes from the page's own props

The chat line element carries only a display name. Two React fibers above it
sits Twitch's message record, and the script reads it:

| Field | From | Used for |
|---|---|---|
| `id` | `message.id` | the room's identity: dedup, echo verification, anchors |
| `at` | `message.timestamp` | real ordering, reaction timing, "how long ago" |
| `login`, `userId` | `message.user` | own-line detection, broadcaster, persona mentions |
| `isBroadcaster` | `message.badges` has `broadcaster`, or the badge `alt` | the one person whose word is final |
| `isHistorical` | `message.isHistorical` | scrollback never starts a reaction |
| `replyToId`, `deleted` | `message.reply`, `message.deleted` | threads; removed lines drop out |

A line whose props cannot be reached (a Twitch redesign) falls back to the old
`author + text` key and is marked `identity: "dom"`. The room then behaves as
it did before the identity pass for that line only. Two genuine messages with
the same text from the same person are two events when they have ids, and were
one before.

Selector chain for the line elements, first match wins:

```
div[data-a-target="chat-line-message"]
.chat-line__message
[data-test-selector="chat-line-message"]
```

The **text** is still the DOM walk: `@mentions` are their own element, emote
`<img>` nodes contribute their `alt` (the emote code), and every emote that
rendered is reported separately so the room knows which codes exist here.
Emote-only messages come back as whitespace runs between image nodes; those are
collapsed.

### Stream metadata

`ViewManager.readStreamMeta(channel)` asks, from inside a chat view, the same
public GraphQL query the Twitch page uses to draw its own header: title,
category, whether the stream is live, viewer count. Read-only, unauthenticated,
and polled once a minute while auto mode runs. When it cannot answer the app
carries on without metadata rather than guessing. See CHAT_ENGINE.md §6 for what
the answer feeds.

---

## 5. Sending a message

The only route into Twitch's Slate composer that works from a background view is
the system clipboard.

### The clipboard lock

The clipboard is a single global resource. Two overlapping sends interleaved:
the second overwrote the first's text mid-paste, and because `selectAll()` /
`delete()` silently do nothing when focus has moved, the paste **appended**
instead of replacing. The result was one account posting the tail of its own
message glued to the whole of another account's.

Every send now serialises through `withClipboard()` in `views.ts`, a promise
chain that survives rejections.

### The send path

```
availability probe   cheap sendGate(slot, 0) calls in the room pass: all the
                     unread slots at once on the first pass, then one per pass
                     round robin, so
                     readiness is never older than a few seconds
  -> dispatch        the room clock picks a buffered candidate whose account can send
  -> sendGate(1.5s)  a short wait for a box the probes already saw
  -> focus()         focus the composer, retry once after 250ms
  -> fill            insertText (clipboard is the fallback, under the send lock)
  -> read-back       the box must hold exactly the message, or nothing is sent
  -> Enter           submit
  -> confirmLanded   the line must appear with exactly the message's text
  -> room echo       the id-keyed scrape verifies the claim (see §8)
```

Two verifications, on purpose. `confirmLanded()` compares the posted line for
**equality**, not containment: a line that contains the message with other text
attached is reported as `posted text differs from the candidate`, never as a
success. The room then matches the echoed line against the pending **claim** for
that login; a mismatch is a send-integrity error that quarantines the account
for thirty seconds, resets its composer, and is never counted as a sent message.

### The gate

`sendGate(slot)` reads the DOM and distinguishes:

| Condition | Reported as |
|---|---|
| `You can chat in Ns` in the input area | `slow mode - Ns left` |
| "Log in" present and no chat input | `this account is signed out of Twitch` |
| editor `contenteditable="false"` | `Twitch has the chat box disabled` |
| editor missing | `chat box not loaded yet` |

**The gate is checked before generating, not after.** On a slow-mode channel most
turns land inside the cooldown, and generating first would spend a model request
on a message that was never going to be accepted.

---

## 6. Providers

Everything above the provider seam - auto mode, personas, the room,
deduplication, the knowledge base - is written against one interface and knows
nothing about where text came from.

```ts
generateComment(prompt: string, systemPrompt?: string): Promise<string | null>
isRateLimited(): boolean
holdReason?(): string | null
```

`systemPrompt` is separated from `prompt` so a provider can **cache** the
several-thousand-token knowledge brief instead of re-reading it every turn.

### direct

A hidden `WebContentsView` pinned to the `claude.ai` origin, in its own
partition. Requests run as page scripts rather than `net.fetch` so they carry the
page's own cookies, CSRF state and bot-check clearance - the same thing a real
tab sends. Nothing in this path ever sees the user's password.

`backgroundThrottling` is disabled: the view is never attached to the window, so
Chromium would otherwise throttle its timers and the completion stream would
stall.

Login is a window the user drives. Closing it proves nothing - `verify()` asks
`/api/organizations` and `/api/account`, and that call is the only thing that
flips `loggedIn`.

Token counts are `chars / 4` estimates. claude.ai's web session never reports
real counts, and the dashboard says so, because a made-up number that looks
authoritative is worse than an honest estimate.

### bridge

A local Claude CLI process, reached over an IPC pipe (managed mode) or TCP
(manual mode). Reports **exact** input tokens, cache writes, cache reads, output
tokens, cost, latency, time-to-first-token and queue delay.

It holds **one** warm worker with the system prompt already cached, which is
why `systemPrompt` is fixed at worker start: sending a different one restarts
the worker. The app launches it with `--workers 1`: the chatter keeps a
persistent room conversation in the worker, and three workers would be three
memories of the same room.

**Session epochs.** A generation request carries `keepConversation` and
`resetBefore`. The chatter keeps the conversation between batches so the model
retains short-term context, and asks for a reset itself when the conversation
has grown past `EPOCH_POLICY.contextTokenLimit` tokens (24k) or
`turnLimit` turns (40), when the channel changes, or when the system prompt
changes (which restarts the worker anyway). Each reply reports
`turnsInSession` and `contextTokens`; a reply with `turnsInSession: 1` that
the app did not ask for means the worker restarted, and the next request opens
with a room snapshot. Nothing depends on Claude Code's session files:
`--no-session-persistence` stays on and a crash is recovered by re-sending
compact state. A one-off request (the Test button) leaves `keepConversation`
off and the worker clears after it, exactly as before.

Two worker flags are settings (`bridgeEffort`, `bridgeLeanSystemPrompt` in
config.json): `--effort` and `--exclude-dynamic-system-prompt-sections`. See
CHAT_ENGINE.md §14 for what the benchmark found.

Managed mode needs no stored secret at all. Manual mode stores a pairing token
encrypted in the OS keystore where one is available, session-only where it is
not; the status panel says which.

### Choosing

`ProviderManager` routes and keeps usage separate. `isRateLimited()` is
deliberately per-**selected**-provider rather than "either one is fine": auto
mode must hold when the chosen provider cannot answer, instead of quietly
spending the other account. Fallback to direct exists but is opt-in and off by
default.

`holdReason()` passes the provider's own explanation through - the bridge can
tell a rate limit from a spent allowance from a dead sign-in, and knows when it
expects to recover. The panel says which, rather than guessing "usage limit".

---

## 7. Configuration

`Store` reads and writes `config.json` under Electron's `userData`. Every field
is re-validated on read; out-of-range slot numbers are dropped rather than
trusted.

Notable defaults:

| Key | Default | Note |
|---|---|---|
| `channel` | `firemkr` | |
| `minInterval` / `maxInterval` | 8 / 20 s | the room send clock: the gap between any two of our messages |
| `cadenceMode` | `adaptive` | `adaptive`: the interval while the room warrants activity; `strict`: a production target whenever an account can send. The room loop and the generation loop have their own internal cadences and no setting. |
| `minChatters` | 1 | real people required before auto mode speaks |
| `bridgeEffort` | `low` | Claude Code `--effort` for the chatter worker; `null` for the CLI default |
| `bridgeLeanSystemPrompt` | true | pass `--exclude-dynamic-system-prompt-sections` |
| `recordSessions` | true | write aligned session recordings under `<userData>/sessions/` |
| `transcriptFile` | null | a file a local transcriber appends streamer speech to |
| `claudeProvider` | `direct` | bridge is opt-in |
| `bridgeLaunchMode` | `managed` | the path that needs no stored secret |
| `bridgeAutoStart` | true | |
| `bridgeFallbackToDirect` | false | never silently spend the other account |
| `autoModeEnabled` | **never restored** | |

`autoModeEnabled` is explicitly not persisted across launches. Auto mode posts to
a live channel; resuming it because it happened to be on when the app closed
means the first thing a launch does is start typing. It is always a decision made
after the window is open.

---

## 8. Auto mode

`BotManager` in `bot.ts`.

### Who owns what

The application owns timing, account selection and eligibility, Twitch's
limits, the room, the stream, message identity, recent history, facts and
questions, semantic coverage, personas, candidate freshness and invalidation,
duplicate prevention, and whether generation is warranted. The model owns one
thing: turning a small local plan into natural wording. It is never asked
whether the turn should exist; `(nothing)` is not part of the contract, and a
reply that tries to decline is counted and discarded, never posted.

### Three loops, three clocks

Three responsibilities, three timers. They share state and never each other's
timing. Only the send loop is on the interval the operator sets.

```
room        every 250 ms, rescheduled after the pass finishes, so a slow
(A)         readChat never queues behind itself and never delays a send
              readChat() -> room.ingestDetailed() (id-keyed) -> StreamState, recorder
              room.drainIntegrityEvents() -> verified / mismatch / unclaimed
              readStreamMeta() once a minute, never awaited
              availability probes: every slot with no reading at all on the
                pass that finds them, then one refresh per pass, round robin
              refreshRoomView(): assessRoom() and buffer.prune(), each
                recomputed only when the room's shape changed or the 500 ms
                view TTL expired
              new lines -> generationPass("room-event")

generation  event-driven: a room event, a send, a batch landing, a starved
(B)         send slot. A 300 ms heartbeat catches only what none of those
            cover (a candidate ageing out of a completely still room).
            Single-flight: one request in the air however many callers ask.
              when valid depth <= refillDepth (2, or enough to cover one p95
              model call at the configured cadence) and generation is warranted:
                eligiblePersonas()   signed in, not quarantined, under budget,
                                     off cooldown by the time the batch arrives
                buildBatch(avoid)    4-8 plans for distinct accounts, steered
                                     off a beat or topic the room has covered
                buildBatchPrompt()   snapshot (fresh epoch) or delta since the
                                     model-seen cursor
                provider.generateBatch()   one model call
                parseBatch() -> intake (vocabulary, emotes, emoji, in-batch
                                duplicates, over-length) -> buffer

send        sleeps until nextSendAt (20-200 ms resolution), never on a fixed
(C)         grid, and never waits on the model or on a scrape
              sendBlocker()        hard blockers only, in both modes
              adaptive only        assessRoom().active, else a semantic hold
              buffer.pick()        a valid candidate whose account can send now
              safety nets          answered question, duplicate against the room
              room.claim()         claimed synchronously
              injectMessage()      1.5 s composer budget, read-back before Enter
              verify               confirmLanded equality, then the room echo
              armSendClock(landed) target = landed + min + rand(max - min)
                                   nextSendAt = target - measured dispatch p50
```

### The room send clock

`minInterval`/`maxInterval` is the gap between any two of our messages,
whichever account sends. There is one clock for the fleet; there are no
per-account timers. Each account keeps its own cooldown
(`minInterval x (signedIn - 1)`, floored at 2 s and capped at 30 s), its
18-per-30 s budget, and its slow-mode cooldown from the last probe or send.

The anchor is the **landed message**, never the start of a turn, of generation
or of composer probing. The interval is the gap between messages, so the clock
starts the next attempt one measured dispatch median early and the message
lands on target. That lead is capped at the interval floor, which is the
largest value that can never pull an attempt earlier than the message that
just landed; capping it lower silently puts the rest of a slow composer back
on top of every gap.

**Adaptive** (default), realism first: the interval is the spacing while
`assessRoom()` says the room warrants activity: a real person typed within
45 s, the streamer is active, or a reaction is running. Semantic holds: the
room already reacted, our accounts are more than 85% of the last twelve lines,
or nothing is new since our last message (until a silence of at least 45 s,
which is then broken once).

**Strict**, cadence first: the interval is a production target whenever at
least one account can legitimately send. The same semantic findings never
touch the clock — they change what is generated (see below). Only the hard
blockers stop a send: auto mode off, no slots, no signed-in slot, no chat read
yet, `minChatters`, a provider that is both unavailable and has left the
buffer empty, an empty buffer, no eligible account, Twitch's own refusal, or a
send-integrity failure. Every missed slot is recorded with its reason and its
kind (`cadence.holds`, `cadence.lastHoldKind`).

### Saturation changes the plan, not the clock

`assessRoom()` returns the room's semantics and two readings of them: a `hold`
for adaptive, and an `Avoidance` for the planner.

| semantics | adaptive | strict |
| --- | --- | --- |
| the beat is covered (>= 8 reactions, >= 3 ours) | hold: "room already reacted" | `avoid.currentBeat`: the beat's own line leaves the anchor pool, act allocation drops to the decay branch, so no reflex and no echo — replies to other viewers, observations, side topics, plain remarks instead |
| the topic is worked over | (content only) | `avoid.topic`: the prompt is told to move on from it; no question is forced in its place |
| we dominate recent chat | hold | `avoid.preferMove` |
| dead room / nothing new | hold | (no effect: only hard blockers stop strict) |

`wasRerouted()` counts the first row only — the condition that in adaptive
produces silence — and it lands in `cadence.strictReroutes`. Adaptive's
`cadence.semanticHolds` is the same event on the other side of the switch.

### The candidate buffer

One model call produces several candidates for several accounts; the clock
drains them one at a time. Every candidate carries its plan, the room cursor
and the decisive and grounding versions it was written against, and an expiry
by freshness class (reflex 8 s, reaction and reply 25 s, observation and
question 60 s, plain remark 90 s). `buffer.prune()` runs in the room loop, skipped
when neither the room nor the buffer has changed inside 500 ms, and throws
away what the room has moved past: expired; account gone; a streamer fact
established (questions, streamer-directed lines); a decisive moment replaced
the one a reflex was for; the anchor line was deleted; the question was
answered or a viewer asked it; too many informative real lines since the plan;
someone said it (the room duplicate test); an emote code that has not rendered
here. Four "lol"s do not invalidate a reflex. A failed candidate never triggers
a model call by itself; the buffer holds alternatives.

### Session epochs

With the bridge, the worker keeps the conversation between batches. The bot
tracks `modelSeenSeq`: a fresh epoch opens with the last fourteen lines and
the compact state; every later request sends only lines after the cursor (at
most forty, older ones as a count) plus the state that changed. The model's
conversation is short-term context, never the database: room and stream state
stay authoritative, and the epoch is reset by the app at 24k context tokens or
40 turns. Direct mode has no conversation, so every request is a snapshot.

### Identity

Personas are keyed by Twitch login, not slot. Session mood and per-account
memory live in `BotManager` maps keyed by login and are reset when auto mode
starts. Emotes observed in the channel are cached to
`<userData>/emotes-<channel>.json` on stop and revalidated by being seen again.

### Send integrity

`room.claim()` records what a login is about to post. When the scrape brings
back a line from that login, the room compares it with the pending claim:
equal text is **verified** and the line inherits the plan; a line that
contains the claim's text with other text attached is a **mismatch**; anything
else from our login is **unclaimed** (typed by hand). A mismatch increments
`integrityErrors`, quarantines the slot for 30 s, reloads its chat page, and
is written to the recording. It is never counted as sent.

### Hold reasons

`holdReason()` walks the reasons auto mode is not posting, in order: auto mode
off, no slots, none signed in, provider holding (in the provider's own words),
not enough real chatters (naming who did count), no chat read yet, Twitch
blocking, or (adaptive) the room's own hold.

## 9. Diagnostics

Every decision produces a `BotDecision` in a 20-entry rolling log (and a
5,000-entry session log for offline analysis):

| Outcome | Means |
|---|---|
| `sent` | landed in Twitch chat with exactly the candidate's text |
| `dropped` | a candidate was rejected at intake or by a dispatch safety net |
| `blocked` | accepted by us, refused by Twitch or the composer |
| `invalidated` | a buffered candidate was thrown away before dispatch, with the reason |
| `integrity` | our login posted something other than the candidate |
| `hold` | a dispatch slot passed with nothing sent, and why (rate-limited to one log line per reason per 5 s) |
| `batch` | one model call: plans in, candidates out, epoch turn, prompt tokens, latency |

`BotStatus.generation` carries the batch figures: calls, candidates
generated / kept / sent / invalidated (by reason), buffer depth, starvation,
latency p50/p95, candidate age at send, the epoch (turn, context tokens,
resets), tokens by kind (uncached input, cache write, cache read, output) with
cost, and the three ratios that matter: **model calls per sent message**, cost
per sent message, prompt tokens per sent message. `BotStatus.room` carries the
room's own reading (energy, phase, what is saturated, what strict is doing about
it, room updates per minute) so the panel never reports a semantic finding as
though auto mode had stopped. `BotStatus.cadence` carries
the mode, the interval, the measured gap distribution and the hold counts.

The panel summarises as `N sent, N model calls, N ready, N blocked, N dropped`;
the tooltip carries the rest, including the realised distribution of sent
messages against the active profile.

The bridge panel's "Tokens used" is every token the model processed. The old
figure was uncached input only, which read as "2" on a 6,000-token call.

## 10. IPC surface

`preload/index.ts` exposes a context-isolated bridge; `index.ts` handles roughly
forty channels, grouped:

- `state:get`
- `account:*` - select, step, add, enable, remove, rename, login, signout
- `channel:set`
- `automode:*` - set, intervals, cadence, minchatters
- `claude:*` - login, verify, logout, resetusage
- `provider:*` - set, fallback, autostart
- `bridge:*` - launchmode, pair, start, stop, restart, check, restartworker,
  authenticate, recheckauth, metrics, test, resetusage
- `chat:activechatters`, `overlay:set`, `layout:get`, `limits:get`

---

## 11. Build

```bash
npm run dev
```

```bash
npm run build
```

```bash
npm run test:pipeline
```

`npm run dev` runs Electron with watch. `npm run build` compiles main and
renderer then copies html/css assets. `npm run dist` packages with
electron-builder. `npm run typecheck`, `npm run test:bridge`,
`npm run test:bridge:resilience` and `npm run bench:bridge` are also available.

The offline suites all load from `dist/`, **not** from `src/` - run
`npm run build` first or you will be testing stale JavaScript.

| Script | What |
|---|---|
| `npm run test:pipeline` | identity, integrity, parsing, planning, invalidation, knowledge, profiles, the saturation/reroute split, and the strict / adaptive cadence properties on a virtual clock (98 checks) |
| `npm run bench:cadence` | the send scheduler alone: mean/p50/p95 gap, share strictly inside the configured band, starvation, model calls per sent message, against ideal and realistic composers |
| `npm run fixtures` | regenerates the synthetic recordings the cadence checks replay, including the room that reacts hard enough to saturate its own beat |
| `npm run replay -- <session.jsonl> [--mode strict] [--min 1 --max 2] [--accounts 9]` | replays a recording through the real pipeline with a fake Twitch and a fake model on a virtual clock; prints calls per sent, yield, invalidations, gaps, tokens, cost |
| `npm run bench:chatter -- <session.jsonl> --minutes 3 --configs low+lean,default` | the same replay in real time against the real Claude Code worker, per effort / lean-prompt configuration; spends API calls |
| `npm run analyse:corpus` | measure the corpus or a recorded session; `--write` appends a profile snapshot |
| `npm run export:blind-review -- --generated <session.jsonl>` | unlabelled real/generated mix for a human reviewer |
| `npm run test:corpus-overlap -- --generated <session.jsonl>` | memorisation check against the corpus |

electron-builder notes for this workspace: `electronVersion` is pinned,
`npmRebuild` is false, and no top-level `productName` is ever added. The
`knowledge` extraResource ships the markdown and `profiles/*.json`, never
`corpus/`.
