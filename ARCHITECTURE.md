# ARCHITECTURE

How the Twitch Instance Manager desktop app is put together and what happens at
runtime. Companion document: [CHAT_ENGINE.md](CHAT_ENGINE.md), which covers how
messages are actually written.

---

## 1. What it is

An Electron desktop app that runs up to twelve signed-in Twitch accounts side by
side in one window, plus an **auto mode** that generates and posts chat messages
as those accounts using Claude.

Local only. No server, no relay, no database. One npm workspace, `apps/desktop`.

```
apps/desktop/src/
  main/          Electron main process
    index.ts       window, views, IPC surface, slot switching
    views.ts       Twitch views: layout, chat + emote scrape, stream metadata, message injection
    bot.ts         auto mode: the tick loop, opportunity, plan, gates, prompt assembly
    room.ts        shared model of what chat is doing: phases, dedup, emotes, social state
    stream.ts      StreamState: title/category/liveness, utterances, the fact ledger, transcript tail
    plan.ts        opportunity score, the local message plan, surface style, intent derivation
    personas.ts    login-keyed identity: baseline traits, typing habits, session mood, memory
    profiles.ts    corpus profiles (measured distributions) and selection
    knowledge.ts   compiles the markdown knowledge base into the runtime prompt, lexicon retrieval
    metrics.ts     realised distribution of SENT messages, cost, session quality
    recorder.ts    aligned session recordings (JSONL)
    claude.ts      direct provider - a hidden claude.ai session
    store.ts       config.json read/write with per-field validation
    providers/
      types.ts     the provider seam
      manager.ts   chooses direct vs bridge, keeps usage apart
      bridge.ts    local Claude CLI provider over pipe or TCP
  preload/       context-isolated IPC bridge
  renderer/      the app's own UI (header, rail, settings, diagnostics)
  shared/        types, layout constants, partition naming
  scripts/       analyser, simulators, blind-review export, corpus-overlap test
knowledge/       the markdown knowledge base, profiles/ and corpus/ (see CHAT_ENGINE.md)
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

Selector chain, first match wins:

```
div[data-a-target="chat-line-message"]
.chat-line__message
[data-test-selector="chat-line-message"]
```

For each line:

- **author** - `[data-a-target="chat-message-username"]`, then two fallbacks.
- **text** - the message body is *walked* node by node rather than collected from
  a fragment list. A fragment list drops everything that is not plain text, so
  `@mentions` (their own element) went missing and `"firemkr too tired to talk"`
  arrived as `"too tired to talk"`. Emote `<img>` nodes contribute their `alt`,
  which is the emote name, for the same reason.
- **emotes** - every `<img>` that rendered as an emote (`chat-image` class or an
  `/emoticons/` source) also reports its code separately. That list feeds the
  room's cache of emotes that genuinely exist in this channel, which is the only
  source of emote codes the generator may use.
- **isBroadcaster** - read from badge `alt` text, not only from the channel name.
  A display name can differ in case or characters from the channel login, and
  getting this wrong means the one person in the room whose word is final reads
  as an ordinary viewer.

Emote-only messages come back as whitespace runs between image nodes; those are
collapsed so they do not fill the prompt with blank lines.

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
sendGate(slot)      is Twitch willing to accept a message right now?
  -> focus()        focus the composer, retry once after 250ms
  -> clipboard      write text, paste into the composer
  -> Enter          submit
  -> SendResult     { sent, reason? }
```

`focus()` accepts a **descendant** of the editor as focused, not only an exact
match: Slate moves focus onto a child text node as soon as the composer has
content, and requiring an exact match made a working composer look unusable on
every turn after the first.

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
(manual mode). Reports **exact** input/output tokens, cache reads, cost, latency,
time-to-first-token and queue delay.

It holds a warm worker with the system prompt already cached, which is why
`systemPrompt` is fixed at worker start: sending a different one restarts the
worker. It is a setting, not a per-message field.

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
| `minInterval` / `maxInterval` | 10 / 30 s | room-mode pacing |
| `minChatters` | 1 | real people required before auto mode speaks |
| `perAccountIntervals` | false | each slot on its own timer instead |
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

### Why one room, not one bot per account

Each account used to run its own timer and its own Claude call. That is why nine
of them independently asked the streamer the same thing within a few seconds, and
why the token bill was nine times what it needed to be.

Now: one tick looks at one shared room, decides whether **anybody** should speak,
picks one persona, and makes **at most one model call**.

### The tick

Room mode ticks every 400-2000 ms (`TICK_FLOOR_MS` / `TICK_CEILING_MS`). The
floor matters: a fixed 2 s tick silently turned a 1-5 s interval setting into
2-6 s, which is why a short interval looked ignored.

Per-account mode ticks every 250 ms because several accounts can come due at
once, but **generation is serialised through the shared room** in both modes:
one in flight, two during a spike (the second a reflex, still coordinated through
the same room state). Three prompts running in parallel over the same moment
was the original "independent interviewers" failure reintroduced through
concurrency, and it is gone.

### Opportunity, not interval

The interval is when a turn becomes *due*. A due turn is the chance to consider
a message, and `scoreOpportunity()` (CHAT_ENGINE.md §8) decides whether there is
anything to say: the streamer just spoke, a real viewer added something new, the
room is in a reaction, we have not spoken for a while, we are not almost the
entire room. Below the threshold the tick ends for free, with its reasons logged.
A quiet room with nothing new since our last message is held until a long
silence has passed; a spike may buy one burst turn before the interval.

### Order of operations

Everything cheap happens before the expensive call, so a tick that will not
produce anything costs nothing.

```
1  pollChat()          scrape DOM -> room.ingestDetailed() -> StreamState, recorder
   maybeRefreshMeta()  title/category/liveness, once a minute, never awaited
2  scoreOpportunity()  is there anything to say? (free; ends most idle ticks)
3  eligible()          slots signed in and off their own cooldown
4  select()            weighted by talkFrequency, idleness, and being mentioned
5  sendGate()          ask Twitch before asking Claude
6  buildPlan()         local: act, target, length, casing, stretch, punctuation, emoji, emotes
7  buildPrompt()       compiled system core + stream brief + room + plan + retrieved lexicon
   ------------------- the one expensive call -------------------
8  generateComment()
9  parseMessage()      the text, or null for "(nothing)"
10 post-gates          stale (semantic) / vocabulary / emotes / emoji / answered question / duplicate / over-composed
11 deriveIntent()      the behaviour class, from the text and the plan
12 room.claim()        claimed synchronously so a concurrent turn cannot race it
13 injectMessage()     clipboard-serialised send
14 record              metrics (realised distribution), persona memory, session recorder
15 rearm()             next-eligible anchored to when the message actually landed
```

Step 15 matters: anchoring to when the work *began* meant a slow generation ate
the interval. Anchoring to when the message *landed* means the next one is one
interval after it.

### Identity

Personas are keyed by Twitch login, not slot. Session mood and per-account
memory live in `BotManager` maps keyed by login and are reset when auto mode
starts. Emotes observed in the channel are cached to
`<userData>/emotes-<channel>.json` on stop and revalidated by being seen again.

### Cooldown spacing

`eligible()` spaces accounts by `minInterval x (signedInAccounts - 1)` rather
than a flat multiple. A fixed 3x spacing meant that with two accounts signed in,
both were always cooling down, no persona was ever eligible, and the room
interval was silently overridden by a per-account rule.

If nobody is off cooldown, the room interval wins and whoever spoke longest ago
takes the turn.

### Hold reasons

`holdReason()` walks the reasons auto mode is not posting, in order: auto mode
off, no slots, none signed in, provider rate-limited (in the provider's own
words), not enough real chatters (**naming who did count**, because an
unarguable "0 of 1" cannot be checked against what is visibly on screen), no chat
read yet, or Twitch blocking.

---

## 9. Diagnostics

Every turn produces a `BotDecision` in a 20-entry rolling log (and a 5,000-entry
session log for offline analysis):

```ts
outcome: "sent" | "silence" | "dropped" | "blocked"
slot, reason, intent, candidate, duplicateScore, promptTokens, calledModel
```

The renderer summarises as `N sent, N stayed quiet, N blocked, N dropped`. The
panel stays minimal; the tooltip carries the rest:

- `modelCalls` and `modelCalls / sent` - cost per sent message is the number
  that actually matters - plus `cheapSkips`, the ticks that resolved without
  calling the model, and the last opportunity score with its reasons.
- The stream: title, category, the active corpus profile and whether it is
  calibrated, the reaction phase, how many channel emotes have been seen, the
  transcript source, the facts the streamer has established.
- The **realised distribution of sent messages** next to the reference profile
  (one-word, ≤3, ≥8, caps, lower, question, emoji, punctuation), input tokens
  per sent message, latency p50/p95, and any distribution warnings or
  session-quality patterns (CHAT_ENGINE.md §12).

`BotStatus.stream`, `BotStatus.opportunity` and `BotStatus.realised` carry the
same data over IPC.

Meanings:

| Outcome | Means |
|---|---|
| `sent` | landed in Twitch chat |
| `silence` | no message was warranted, or the model replied `(nothing)` |
| `dropped` | a candidate was generated and then rejected by a post-gate |
| `blocked` | the message was accepted by us and refused by Twitch |

Staying quiet is a normal outcome, not a fault, and is counted alongside the rest
rather than hidden as a failure.

---

## 10. IPC surface

`preload/index.ts` exposes a context-isolated bridge; `index.ts` handles roughly
forty channels, grouped:

- `state:get`
- `account:*` - select, step, add, enable, remove, rename, login, signout
- `channel:set`
- `automode:*` - set, intervals, peraccount, minchatters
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
npm run simulate
```

`npm run dev` runs Electron with watch. `npm run build` compiles main and
renderer then copies html/css assets. `npm run dist` packages with
electron-builder. `npm run typecheck`, `npm run test:bridge` and
`npm run bench:bridge` are also available.

The offline suites all load from `dist/`, **not** from `src/` - run
`npm run build` first or you will be testing stale JavaScript.

| Script | What |
|---|---|
| `npm run simulate` | guard suite against an uncooperative model (64 checks) |
| `npm run simulate:timing` | virtual-clock sessions: intervals, quiet rooms, per-account (26) |
| `npm run simulate:behaviour` | plan and realised distributions, scenario properties, units (140) |
| `npm run simulate:all` | all of the above plus the corpus-overlap self-test |
| `npm run analyse:corpus` | measure the corpus or a recorded session; `--write` appends a profile snapshot |
| `npm run export:blind-review -- --generated <session.jsonl>` | unlabelled real/generated mix for a human reviewer |
| `npm run test:corpus-overlap -- --generated <session.jsonl>` | memorisation check against the corpus |

electron-builder notes for this workspace: `electronVersion` is pinned,
`npmRebuild` is false, and no top-level `productName` is ever added. The
`knowledge` extraResource ships the markdown and `profiles/*.json`, never
`corpus/`.
