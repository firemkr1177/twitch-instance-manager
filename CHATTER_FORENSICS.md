# Chatter Pipeline Forensics

Read-only audit of the Twitch Instance Manager generation pipeline, for the
next architecture pass. Nothing in the pipeline was modified.

- Repo: `933f37e` · audit date 2026-09-09
- Runtime config at audit time: provider `bridge`, model `sonnet`,
  `perAccountIntervals: true`, 9 slots, interval 1–2 s, channel `yonnajay`

---

## Evidence base

Every claim below is traced to one of these sources. Line references are to
the working tree at `933f37e`.

- **Source**: `bot.ts`, `room.ts`, `plan.ts`, `stream.ts`, `personas.ts`,
  `knowledge.ts`, `claude.ts`, `views.ts`, `index.ts`, `store.ts`,
  `metrics.ts`, `providers/*`, `bridge/server.mjs`, `bridge/worker.mjs`,
  `bridge/failures.mjs`, both markdown docs, the knowledge markdown.
- **Runtime config**: `%APPDATA%\@tim\desktop\config.json` (bridge usage
  counters: 1,036 requests, $8.28).
- **Two recorded sessions** written by `recorder.ts`:
  `firemkr-2026-09-06.jsonl` (39 min, one real chatter) and
  `yonnajay-2026-09-07.jsonl` (81 min, 314 real chatters).
- **Replayed prompts**: the yonnajay chat replayed through the compiled
  `dist/` pipeline with a capturing fake provider, so the captured prompt is
  byte-for-byte what `buildPrompt()` produces.
- **Two live bridge calls** through the project's own `ClaudeWorker` with the
  real system prompt, to read the CLI's usage envelope.
- **One live Twitch popout** (kaicenat) inspected in a browser for message
  identity in the DOM and in React props.

| Headline | Value |
|---|---|
| Model calls, yonnajay | 388 |
| Sent, yonnajay | 89 |
| Calls per sent | 4.36 |
| Calls → `(nothing)` | 24.7% |
| Real tokens per call | 6,339 |
| Sent per minute on a 1–2 s setting | 1.1 |

---

## 1. Claude session lifecycle

### Direct mode (`claude.ts`)

**A new claude.ai conversation is created for every generation, used once, and
deleted.** The static knowledge is physically inside the user message every
time. There is no conversation to preserve and nothing identifies one.

Exact flow per call:

1. `ProviderManager.generateComment()` concatenates
   `systemPrompt + "\n\n---\n\n" + prompt` into one string
   (`manager.ts:955-958`). claude.ai's web endpoint has no system field, so
   the 11,420-char brief travels as user text.
2. `completeViaApi()` runs a page script in the hidden claude.ai view that
   `POST /api/organizations/{org}/chat_conversations` with
   `uuid: crypto.randomUUID()` (`claude.ts:400-405`).
3. `POST .../chat_conversations/{id}/completion` with `parent_message_uuid`
   fixed to the all-zero UUID (`claude.ts:413-431`). No `model` field is sent.
4. The SSE body is read to completion and concatenated; nothing is streamed
   upward (`claude.ts:434-458`).
5. `DELETE .../chat_conversations/{id}` is fired and forgotten
   (`claude.ts:461-465`).
6. Fallback `completeViaDom()` types the whole string into whatever composer
   `/new` shows (`claude.ts:483-524`).

Why the knowledge is re-sent: because the conversation is discarded. The
`convoId` lives only inside the page script's closure; the main process never
sees it. Token counts are `chars/4` estimates (`claude.ts:18`). The saved
config shows Direct has been used once, and that call failed.

### Bridge mode (`providers/bridge.ts` → `bridge/server.mjs` → `bridge/worker.mjs`)

**One warm CLI process, but a fresh conversation for every request.** No
`--continue`, no `--resume`, no persistent session id is used. The worker
sends `/clear` after every generation; the CLI answers with a new
`session_id`.

1. App: `POST /generate {requestId, prompt, model, systemPrompt}` over a named
   pipe. The system prompt is sent with **every** request
   (`bridge.ts:657-667`).
2. Bridge: `reconfigure()` compares the incoming system prompt string with the
   worker's; identical → no-op, different → worker restart
   (`server.mjs:364-378`). So the system prompt is **transmitted** every time
   over IPC but **installed** once.
3. Worker spawn (once, kept warm):
   `claude --print --input-format stream-json --output-format stream-json --verbose --model sonnet --tools "" --no-session-persistence --strict-mcp-config --setting-sources= --include-partial-messages --system-prompt-file <tmp>`
   (`worker.mjs:800-831`). Readiness probe is a leading `/clear`.
4. Per request: await the previous `/clear` barrier (`worker.mjs:1291`), write
   one `{"type":"user", session_id}` line, wait for the `result` envelope,
   then immediately schedule `/clear` (`worker.mjs:1311, 1355-1373`). If the
   session id does not change after `/clear`, the worker restarts.
5. Under load the pool grows to 3 processes (`WorkerPool.submit`,
   `worker.mjs:1539-1553`); each is its own conversation.

So: same process, system prompt fixed on disk, but the model sees exactly one
user turn per request and zero conversational context. The API's prompt cache
is the only thing carrying anything between requests (see §9).

---

## 2. Exact prompt size

Measured by replaying the yonnajay recording through `dist/main/bot.js` (six
turns captured). The app's own estimate is `chars/4`; the CLI reported real
counts on the live probe.

| Portion | chars | est. tokens (chars/4) | Changes between adjacent calls? |
|---|---:|---:|---|
| Static knowledge brief (system) | 11,420 | 2,855 | No. Byte-identical every call. |
| Dynamic user block, total | 1,949–3,214 | 488–804 | Yes, almost every block. |
| identity + persona lines | ≈290 | ≈70 | Persona changes with the chosen slot. |
| latest real line + energy line | ≈150 | ≈40 | Energy line was identical on the diffed pair; the quote changes. |
| room digest (`room.digest()`) | 484–606 | 120–150 | Yes. |
| recent 8 lines verbatim | 379–481 | 95–120 | 5 of 8 lines identical to the previous prompt. |
| plan lines | ≈400 | ≈100 | Sampled per call. |
| lexicon retrieval | 0–900 | 0–225 | Present on ~half of calls. |
| output instruction (incl. `(nothing)`) | ≈190 | ≈48 | No. |
| **Total, app estimate** | 13,370–14,630 | 3,343–3,659 | |
| **Total, CLI-reported (live probe)** | — | **6,339 / 6,367** | All as `cache_read_input_tokens`; `input_tokens` = 2. |

Two consequences. The real prompt is about **1.7×** the app's estimate; the
recorder's `inputTokens` (3,344–3,846) understates every logged call. And the
~2.7k-token gap between estimate and reality is not explained by tokenisation
alone; Claude Code appends its own system sections even with
`--system-prompt-file` (the CLI exposes
`--exclude-dynamic-system-prompt-sections` for exactly this; the bridge does
not pass it). Unverified which sections, but the count is measured.

Previous-conversation context: **none** in either provider (§1).

A captured user block, verbatim (chronic_redux turn, spike phase):

```
You are chronic_redux, one viewer in the Twitch chat for yonnajay. Type the one message you would type right now, or decide you would type nothing.

You in particular: leans on slang; often ends with an emoji; will write a full sentence when they have something to say. You usually skips apostrophes (dont, cant); never ends with a full stop.

A real viewer (yk_kaseyy) typed, just now: "good"
That is a real person, not one of your side.

The room right now: a normal conversational pace; the room is in the spike of a reaction.

Shared state of the room:
chat energy: steady; reaction phase: spike
what real people in chat just said — this is what you are in the room with:
  - jezeilo: Yay
  - amirrrrrrrvvv: yonnajSideeye yonnajSideeye yonnajSideeye yonnajLove ...
  - wwwhaylvlogs: yess
  - jazzlynnasadiii: THEREEEE
  - Samuel_c0staa: finaly
  - yk_kaseyy: good
current topics: mods, hi, good, finaly
ground already covered by questions: location
questions already asked and not yet answered — do not re-ask these:
  - where the mods at 😭😭😭
  - MODS?

Recent messages, oldest last. A line marked [one of your accounts] ...
leoooo729: MODS
vgmz98: there
jezeilo: Yay
amirrrrrrrvvv: yonnajSideeye yonnajSideeye ... (same line again)
wwwhaylvlogs: yess
jazzlynnasadiii: THEREEEE
Samuel_c0staa: finaly
yk_kaseyy: good

This message:
- This is a reflex. No thought between the moment and typing. Nothing clever.
- Length: one word.
- Not addressed to anyone; just typed.
- Not a question.
- Typing: all caps; one stretched vowel is fine; no punctuation; no emoji.
- No emote codes at all; none are known for this channel yet.
- Say one thing. Never repeat, rephrase or re-ask anything above. Never explain.

Words that might fit here, only if one genuinely does; plain language is just as good:
- `OOOO` / `OOOOOOOOOOOOOOOOOO` / ... (five lexicon lines)

Reply with the message text only, exactly as it would appear in chat. No label, no quotes, no explanation. If a real viewer would type nothing at this moment, reply with exactly: (nothing)
```

Note that six of the eight "recent" lines are already printed inside the
digest three paragraphs earlier. Every real line reaches the model twice per
prompt.

---

## 3. Why `(nothing)` happens

### Measured rate

| Session | model calls | sent | `(nothing)` | null/error | dropped by post-gates | blocked by Twitch/composer |
|---|---:|---:|---:|---:|---:|---:|
| yonnajay 09-07 (314 chatters) | 388 | 89 (23%) | **96 (24.7%)** | 11 (2.8%) | 124 (32%) | 68 (17.5%) |
| firemkr 09-06 (1 chatter) | 213 | 95 (45%) | **33 (15.5%)** | 2 | 56 (26%) | 27 (13%) |

Longest run of consecutive `(nothing)` replies: 10 (firemkr), 6 (yonnajay).
Model-call counts are derived from the recorder (sent + silence-with-model +
dropped + blocked); the recorder does not log `calledModel` separately.

### Local checks that already run before Claude

In `runTurn()` (`bot.ts:702-774`), in order: provider rate-limited; room
empty; `activeChatters < minChatters`; `scoreOpportunity()` below 0.25; not
due and no burst; no eligible persona (cooldown); slot over its 18-per-30s
budget; Twitch `sendGate` (waits up to 1.5 s). Then `buildPlan()` decides act,
target, length, casing, punctuation, emoji, emotes, question-allowed. In the
two sessions **79% and 95% of ticks ended here** (1,119 and 2,252 cheap
skips), almost all on "nothing to contribute".

### Why Claude is still asked whether to speak

By design, not by accident. CHAT_ENGINE §1 states "Silence is a legal output"
as a hard rule and the bot comment says a timer expiring "is never a reason to
manufacture one" (`bot.ts:44-45`). The scheduler resolves *opportunity*; the
model is then asked a second, independent question about the same moment with
a compact prompt and no memory of having been asked before.

### Every instruction that pushes toward silence

1. **Brief preamble** (system, every call): "typing nothing is a normal
   outcome" (`knowledge.ts:639-644`).
2. **SEMANTIC_CHAT §1.8, compiled**: "Say nothing when:" plus seven bullets,
   then *"Room size inverts this. In a large chat silence is the most common
   correct output — a viewer there types a handful of messages an hour…"*
   (brief lines 17-26). The compressor keeps only the lead sentence of each
   paragraph (`knowledge.ts:172-182, 206-279`), so the source's correction,
   *"A small chat is the opposite … correct for that when the room is
   small"*, **is dropped from the runtime prompt**. The model is told large
   rooms mean silence and is never told the inverse.
3. **PHRASE_FAMILIES §14, compiled**: "4. Silence, if the remaining options
   are all generic." (brief line 83).
4. **User block opener**: "Type the one message you would type right now,
   **or decide you would type nothing**." (`bot.ts:1171-1172`).
5. **User block closer**: "If a real viewer would type nothing at this
   moment, reply with exactly: (nothing)" (`bot.ts:1189-1190`).
6. **Energy brief** for chaotic rooms ends "…an emote, **or nothing**"
   (`bot.ts:122`).
7. **Digest negatives**: "questions already asked and not yet answered — do
   not re-ask these", "this topic is saturated — another factual question
   about it adds nothing", "N% of recent messages are questions; the room is
   already asking plenty", "what accounts on your side have already done: …"
   (`room.ts:1018-1039`).
8. **Plan tail**: "Say one thing. Never repeat, rephrase or re-ask anything
   above. Never explain." (`bot.ts:1184`), plus "Your own last messages, not
   to be repeated in words or in shape" (`bot.ts:1183`).
9. **Plan act briefs** such as "a reflex. No thought between the moment and
   typing. Nothing clever" combined with "Length: one word" and the duplicated
   eight-line window: the only legal one-word reactions are frequently the
   ones already on screen, which items 7-8 forbid. Silence is the remaining
   compliant answer.

Parsing:
`DECLINED = /^[([]?\s*(nothing|no message|nothing to say|silence|skip|pass)\s*[)\]]?[.!]?$/i`
on the first non-empty line (`bot.ts:109, 1207-1218`). A `null` from the
provider (empty result, error) is logged separately as "the model returned
nothing".

### What a manual interval means today

**A. "Opportunity to speak."** `scoreOpportunity()` is documented and coded as
"the opportunity to consider a message, not a reason to manufacture one"
(`plan.ts:84-91`); `nextEligibleAt`/`slotNextAt` only mark when a turn becomes
*due* (`bot.ts:708, 1071-1097`). Nothing in the code treats the interval as a
production target.

---

## 4. Chat ingestion corruption

### How a Twitch message is identified today

| Field | Available in the scrape? | Where |
|---|---|---|
| Twitch message ID | **No** | `readChat()` reads no attribute or prop for it (`views.ts:876-978`) |
| Author | Display name only (not login, not user id) | `[data-a-target="chat-message-username"]` text (`views.ts:901-905`) |
| Timestamp | **No**; stamped with ingest time, or spread over 2 min for the first backlog | `room.ts:30-37, 418` |
| Sequence ID | App-assigned `seq` after dedup | `room.ts:427` |
| Dedup key | `` `${author} ${text}` `` string, 4,000-entry memory | `room.ts:391-400` |
| Source view | Only the attached slot's popout (or the first loaded one) | `views.ts:1045-1051` |

So the room is **effectively diffing a 30-line DOM snapshot by author+text**.
A genuine repeat of the same text by the same person collapses (acknowledged
at `room.ts:391-393`); a scrolled-up pane stops delivering new lines; a reload
loses scrollback; a display name that differs from the login breaks own-line
detection (`room.ts:402-411`).

Verified live on a Twitch popout: the DOM carries only `data-a-user` and an
`aria-label`, but the React fiber two levels above `.chat-line__message` holds
the full message record: `id` (UUID), `timestamp` (ms), `user.userLogin`,
`user.userID`, `badges`, `isHistorical`, `reply`, `deleted`, `messageParts`.
The scraper is standing next to an atomic message identity and not reading it.

### Where the glued words come from

**The send stage, not scraping.** Glued lines were posted to Twitch by our own
accounts, then scraped back as ordinary chat and fed into every prompt for four
minutes. In the 2026-09-06 firemkr session, 23 of our 85 posted lines (27%)
are a truncated fragment of one of that account's own candidates followed by
its next full message.

```
amberyourfav:    [yooo whats go]LOL FIRE            (sent record says "LOL FIRE")
twistedcaliro9:  [still no answer h]man really left us on read
amberyourfav:    [so is smp today or n]ALL THAT FOR NOTHIN
chronic_redux:   [bro really explained an acron]still just offline tho
kingyolowarrior: [ur actually offline tho rig]mystery solved
amberyourfav:    [he probably fell asleep typi]LOL
aydrmann_10:     [WTW ACTUAL]lmao
```

Pattern: every glued line is posted by the account that owns the suffix; the
head is cut mid-word at an arbitrary character; the head never appears in any
`sent` or `decision` record, so it came from a fill that was interrupted and
never logged. The reported examples fit the same shape: `tuffaly`/`tufitaly`
= "…tuf" + "italy…", `waisetup` = "wai…" + "setup…", `fodid` = "fo…" +
"did…".

Mechanism (from the pre-fix code and the fix commit message `933f37e`,
2026-09-07 02:19): the composer clear (`selectAll`/`delete`/`execCommand`)
silently does nothing when Slate has moved focus, so the next fill
**appended**; overlapping sends from different accounts shared the clipboard
and the keyboard; and `confirmLanded()` had a template-literal escaping bug
(`/[\s ]+/` became `/[s ]+/`) so glued lines were logged as "never appeared in
chat" rather than as what was posted. The recorder wrote the clean candidate
as `sent`; the glued text only shows up as a `chat` line seconds later.

State after the fix (`fillAndSubmit` reads the composer back and submits only
when it equals the message, `views.ts:460-465`): the 2026-09-07 yonnajay
session has zero glued posts, and two blocked turns show the guard working
("typing left `yonnajWyonnajW yonnajyonnajW…`", Twitch's emote autocomplete
mangling a fill). The corruption at source is closed; nothing downstream ever
detected it, and the room still has no notion of message identity that would
let it.

Stage-by-stage answer to the question as asked: DOM scraping — no; node
walking — no (it is faithful; emote `alt` is spaced correctly); delta
detection — no, but it faithfully admitted the glued line as new; message
dedup — no; clipboard handling — **yes, pre-fix**; concurrent reads — no;
prompt assembly — no; stale snapshots — no. One residual scrape-side artefact:
emote-only lines become `alt` codes joined by spaces (e.g. "yonnajSideeye
yonnajSideeye …"), which is correct but inflates the prompt.

---

## 5. Repeated chat

**Yes, `buildPrompt()` always includes the last 8 lines, and the digest
includes the last 6 real lines again.** Claude has no idea which lines it has
seen. There is no `lastClaudeSeenMessageId` or equivalent.

- `this.room.verbatim(8)` = last 8 of `recent()` (4-minute window) every call
  (`bot.ts:1180-1182`, `room.ts:849-861`).
- `this.room.digest()` re-prints `realLines(6)` and `streamerLines(4)`
  (`room.ts:999-1011`). Measured: the same 6 lines appear in both blocks in
  every captured prompt.
- Adjacent prompts share 5 of 8 verbatim lines (measured on the replay). In a
  quiet room the overlap is 8 of 8 until someone types.
- The room does keep a monotonic `seq` and exposes `realLinesSince(seq)` and
  `cursor` (`room.ts:663-670`); the plan records `roomCursor`
  (`plan.ts:508`). These are used only by the **staleness gate after
  generation** (`bot.ts:997`), never to slice what the model is shown. The
  primitive for "only new events since a cursor" already exists and is unused
  for that purpose.
- Because each call is a fresh conversation (§1), there is nothing to send
  only-new-events *into*; a cursor is only useful once a session persists.

---

## 6. Global vs per-account intelligence

```mermaid
flowchart LR
  subgraph shared["ONE shared instance (BotManager)"]
    R["Room<br/>messages · seen · claimed · emotes · mentions · fingerprints"]
    S["StreamState<br/>meta · utterances · fact ledger"]
    K["KnowledgeBase brief<br/>(11,420 chars, identical)"]
    M["Metrics + recentPosts + recorder"]
    P["ProviderManager → one bridge worker<br/>(pool 1–3 processes, each a throwaway conversation)"]
  end
  subgraph per["Per login (Map keyed by login)"]
    MO["SessionMood offsets"]
    ME["PersonaMemory<br/>last 5 msgs · lastQuestion · slangUsed · recentActs"]
    PE["Persona traits<br/>(pure function of login hash)"]
  end
  A1["account 1"] --> R
  A2["account 2"] --> R
  A9["account 9…12"] --> R
  R --> P
  S --> P
  K --> P
  MO --> P
  ME --> P
  PE --> P
  P -->|"one candidate"| Send["injectMessage(slot)"]
```

| State | Scope | Where |
|---|---|---|
| Room (chat history, dedup, claims, reaction phase, emotes) | **Global**, one per channel | `bot.ts:126, 180, 204` |
| StreamState (title, facts, utterances) | Global | `bot.ts:127, 181` |
| Claude conversation | **None persists** for anyone (§1) | |
| Semantic history (fingerprints, saturation, open questions, topics) | Global, derived from Room | `room.ts:353, 752-791` |
| Generated-candidate history | Global: `room.claimed`, `room.messages` tagged `us`, `recentPosts` | `room.ts:329, 464`; `bot.ts:146` |
| Persona traits | Per login, deterministic from FNV hash | `personas.ts:163-192` |
| Persona memory / mood | Per login, in-memory, reset on auto-mode start | `bot.ts:170-171, 210-211` |
| Knowledge brief | Global, one string | `knowledge.ts:392` |

The only per-account intelligence that reaches the prompt is three trait
clauses, a habits line, and the account's own last two messages. Everything
the model reasons over is the shared room.

---

## 7. Persona selection

- **Who chooses the account:** `BotManager`, always before the call. Room
  mode: `eligible()` filters slots by `minInterval × (signedIn − 1)` spacing
  (8 s with 9 accounts), then `select()` weights by
  `(talkFrequency + 0.2) × (1 + idleMinutes) × mentioned`
  (`bot.ts:568-600, 741-748`). Per-account mode (the current config): the
  slot whose own timer came due, sorted by due time, up to the concurrency
  cap (`bot.ts:630-655`).
- **Does Claude choose:** never. It is told "You are <login>".
- **Persona data in the prompt:** `describePersona()` = the 3 style traits
  furthest from 0.5 as clauses, plus `describeHabits()` when pronounced
  (`personas.ts:325-349`). Example: "leans on slang; often ends with an emoji;
  will write a full sentence when they have something to say. You usually
  skips apostrophes (dont, cant); never ends with a full stop." ≈170 chars,
  ≈45 tokens. The plan lines add ≈400 chars.
- **"asks short questions":** that string does not exist in the current
  source, knowledge files, or git history. The nearest text is the question
  act brief, "one short genuine question about one thing nobody has asked"
  (`plan.ts:527`), which only appears when the plan chose `act = question`.
- **Can persona bias explain excess questions?** Not in the recorded
  sessions. A question requires `random() < questionBias × 0.2` (×0.35
  quiet), no spike, no saturation, no recent question by this persona, room
  question ratio under 25%, and then a 60% roll (`plan.ts:299-305, 327`).
  Realised question rate of sent messages: 4.5% (yonnajay) and 4.2%
  (firemkr) against a 4.8% corpus reference. Where questions do surface
  disproportionately it is the **intent labelling**, not the persona:
  `isQuestion()` treats any line starting with "u", "you", "is", "do", "can",
  "any"… as a question (`room.ts:107-116`), and `deriveIntent()` then labels
  it `ask_streamer`, which the digest reports back to the model as "what
  accounts on your side have already done". In the firemkr session the room
  was the streamer alone, so 25% of targets were "streamer" by construction.

---

## 8. Current generation granularity

**One model request → exactly one candidate.** No batching anywhere.
`generateComment()` returns one string; `parseMessage()` keeps only the first
non-empty line (`bot.ts:1208`), so even a multi-line reply is cut to one.

| Measure | yonnajay | firemkr | Note |
|---|---:|---:|---|
| Model calls per sent message | 4.36 | 2.24 | CHAT_ENGINE §12 predicted 1.17 on the simulator |
| Model calls per minute, actual | 4.8 | 5.5 | with a 1–2 s per-account setting on 9 accounts |
| Ceiling at 1 s interval, room mode | ≤ 60 | | tick 400 ms, one turn in flight, rearm base+1–2 s |
| Ceiling at 2 s interval, room mode | ≤ 30 | | |
| Ceiling, per-account mode, 9 slots at 1–2 s | ≈ 80–120 | | demand 270–540/min, capped by concurrency 2 (3 in spike) × ~1.5 s latency; bridge queue 8, pool 3 |
| Generation latency mean / p50 / p95 / max (ms) | 1,650 / 1,523 / 2,683 / 3,935 | 1,714 / 1,513 / 2,607 / 7,869 | app-measured around the bridge call, n = 89 / 95 |
| Live probe generation / TTFT (ms) | 1,478 / 854 and 4,163 / 3,357 | | CLI-reported `duration_api_ms` 1,419 / 4,140 |

The gap between ceiling and actual is the opportunity gate: 79–95% of ticks
never reach the model.

---

## 9. Provider model

| | Direct (claude.ai web session) | Bridge (Claude Code CLI 2.1.252) |
|---|---|---|
| Exact model | Whatever the signed-in org's web default is. No `model` field in the completion body (`claude.ts:419-429`). Not observable from the app. | `--model sonnet` → resolved by the CLI to **`claude-sonnet-5`** (read from `modelUsage` on the live probe). |
| Selectable | No. | Yes: `store.bridgeModel` via IPC `bridge:config`; a change restarts the worker (`server.mjs:368-377`). |
| Thinking | Not controllable; web default. | Not configured. Output of 1–6 tokens and TTFT 0.85 s on the probe indicate no extended thinking. No flag is passed. |
| Effort | No. | CLI has `--effort <level>`; the worker does not pass it and strips `CLAUDE_EFFORT` from the child env (`worker.mjs:686`). |
| Streaming | SSE is consumed fully then returned; nothing streams to the bot. | `--include-partial-messages` is on, used only to timestamp first token (`worker.mjs:1092-1098`); text is returned whole. |
| Token accounting | chars/4 estimate. | Exact from the `result` envelope, but the app sums only `input_tokens` (2 per call) and drops `cache_read_input_tokens` (`manager.ts:996-1001`). Config shows 2,056 input tokens for 1,036 requests. The real figure is ≈6.3k per call. |
| Cost, measured | n/a (1 request, 1 failure) | $8.28 / 1,036 = **$0.0080 per call** in production; $0.0013 on the fully cached probe. The 6× gap means production calls are not mostly cache hits: the dynamic block is written to cache each turn at 1.25×, and the prefix cache expires in the 5-minute holes visible in §11. Inference from cost, not a logged field. |
| Latency | Unmeasured; 90 s DOM fallback timeout. | avg 1,546 ms (config), p50 1,523 / p95 2,683 (recorder). |

---

## 10. Knowledge loading

| Source markdown | bytes | Compiled into the runtime brief? |
|---|---:|---|
| SEMANTIC_CHAT.md | 22,404 | §1.5, §1.8, §4, §6.1–6.5, compressed to lead sentences |
| PHRASE_FAMILIES.md | 13,555 | §14 only |
| VARIATION.md | 15,190 | §2, 4, 5, 6, 7 |
| SLANG_KNOWLEDGE.md | 29,860 | Not in the brief; parsed into 37 lexicon entries + §11 neighbours for per-call retrieval (≤3 entries + 2 pairs) |
| COMMUNITY_STYLE.md | 10,306 | §1, 2, 7 |
| VOCABULARY.md | 3,889 | First 18 preferred + full excluded list as two sentences |
| CHAT_EXAMPLES / DATASET_NOTES / README | 35,875 | Never sent |
| **Brief** | **11,420** | ≈2,855 est. tokens; profile `compact` (env `KNOWLEDGE_PROFILE` can select `core` ≈8.9k or `full` ≈14k) |

- **Inserted every turn?** Yes, the whole brief, on both providers. Direct: as
  user text. Bridge: as the fixed system prompt file, which the API caches by
  prefix.
- **What "cache" means in the code:** application memory. `getBrief()`
  re-reads the markdown only when an mtime changes
  (`knowledge.ts:392-395, 485-500`). Provider-level prompt caching happens
  only in Bridge mode, only via Claude Code's own cache breakpoints; the app
  neither requests nor observes it (it discards `cache_read_input_tokens`).
  Direct mode has no prompt caching at all.
- **Is the rich markdown necessary at inference:** it is already not sent.
  What is sent is a lossy lead-sentence compression, and the loss is not
  neutral: the small-room silence correction (§3), every "Measured/Corpus"
  paragraph, and the second sentence of every bullet are gone. The compiled
  text still carries reference-room facts that are wrong for a small channel
  ("Names in ~24% of messages", "seven messages per second"). CHAT_ENGINE
  §15.3 records this gap.

---

## 11. Chat scheduling

**The current scheduler cannot deliver one room message every 1–2 s, and is
not trying to.** Measured on the 1–2 s setting: 1.1 sent/min (yonnajay), 2.4
sent/min (firemkr). Inside a burst the gap is 0.8–2.4 s; between bursts it is
17 s at p90 and up to 42 min.

```mermaid
flowchart TD
  I["configured 1–2 s"] --> T["tick every 250 ms (per-account) / 400 ms (room)"]
  T --> D{"slot due? capacity left?<br/>concurrency 2, +1 in spike"}
  D -->|no| T
  D --> PC["pollChat() DOM scrape<br/>+ sendGate wait ≤1.5 s"]
  PC --> O{"scoreOpportunity ≥ 0.25?<br/>holds: quiet+nothing new ≤ min(45s, 4×interval),<br/>room already reacted, our share > 85%"}
  O -->|"79–95% of ticks: no"| RA["rearm: 400–1000 ms retry, 3 misses → full interval"]
  RA --> T
  O --> E{"eligible / cooldown /<br/>18 per 30 s budget"}
  E --> M["model call 1.5–4 s"]
  M --> N{"(nothing)? 25%"}
  N -->|yes| RA
  N --> G{"post-gates: stale 10%, duplicate 20%,<br/>vocabulary, emotes, answered, over-length"}
  G -->|drop 32%| RA
  G --> S["send: withSend lock (serial across accounts),<br/>gate wait ≤8 s, fill ≤3 attempts, submit ≤2.6 s, confirm ≤3 s"]
  S -->|"blocked 17.5%"| RA
  S --> OK["sent → rearm base + 1–2 s, floor 1.2 s"]
  OK --> T
```

Everything that stretches a requested 1–2 s into a longer gap, in the order
it bites:

1. **Quiet-room hold**: nothing new since our last message → score capped at
   0.05 for up to 4 intervals (8 s) or 45 s (`plan.ts:187-201`).
2. **"Room already reacted" hold** and **share > 85% hold**
   (`plan.ts:152-169`). In a fleet of 9 on a small channel the share hold is
   the normal state.
3. **Per-account spacing in room mode**: `minInterval × (sendable − 1)` = 8 s
   per account with 9 signed in (`bot.ts:571`).
4. **Concurrency cap** 2 (3 in spike) against 9 due timers; bridge queue
   timeout 30 s, pool max 3 (`bot.ts:667-672`, `worker.mjs:738, 1492`).
5. **Pre-call waits**: DOM scrape + `sendGate` up to 1.5 s
   (`bot.ts:82, 767`).
6. **Model latency** 1.5 s p50, 2.7 s p95, 4–8 s max.
7. **Model silence** 25% and **post-gate drops** 32%: a paid turn that
   produces no message, followed by a 0.4–1 s retry and, after 3 misses, a
   full interval (`bot.ts:1089-1107`).
8. **Serial send lock**: every account's fill+submit queues behind the
   previous one; each holds the lock for 0.4–3 s (`views.ts:63-73, 398`).
   `confirmLanded` adds up to 3 s outside the lock.
9. **Composer waits**: up to 8 s for a box that has not mounted, 90 s
   staleness reload (`views.ts:80-92`).
10. **Blocked sends** 17.5% re-arm as misses.
11. **Twitch limits**: slow mode cooldown text, 18-per-30 s budget per slot,
    AutoMod/follower-only silently swallowing.
12. **Rearm floor** 1.2 s after any turn, anchored to turn start
    (`bot.ts:93, 1082`).

Net effect: the setting controls how often the room is *looked at*, and the
holds decide whether anything is said. Cadence is emergent and bursty.

---

## 12. Candidate buffer feasibility

Proposal: one call → 4–8 contextually different candidates → assigned to
different eligible personas → local scheduler sends one at a time → remaining
candidates invalidated when the room meaningfully changes.

**What the provider architecture already supports.** Both providers pass an
arbitrary prompt string and return an arbitrary text; nothing in the transport
limits output shape. The bridge's exact usage envelope makes the cost visible.
The staleness primitives needed for invalidation exist today:
`plan.roomCursor`, `room.decisiveVersion`, `stream.groundingVersion` and
`Room.isLowInformation()` (`bot.ts:990-1007`).

**What would have to change.** `parseMessage()` keeps one line; a structured
multi-candidate parse is needed. `buildPlan()` produces one persona's plan; a
batch prompt has to carry N persona/plan pairs, or move casing/length/emoji
into the local post-processing where they already have gates. The claim/dedup
path assumes one candidate per turn. The scheduler has to become a consumer of
a buffer rather than a producer of turns.

| | A. One call per sent message (today) | B. ~20 paraphrases of one real viewer line | C. One call → 4–8 candidates for different personas |
|---|---|---|---|
| Latency to first send | 1.5–4 s per message, every message | One call, then 0 s per send | One call (≈2–5 s, longer output), then 0 s per send for the batch |
| Token use per sent message | ≈6.3k input (measured), 4.36 calls/sent → ≈27k per sent | ≈6.3k + ~150 output per 20 sends → ≈0.4k per sent | ≈6.5k + ~80–150 output per 4–8 sends → ≈1–2k per sent |
| Staleness | Best: each candidate sees the room as of 1.5–4 s ago | Worst: all 20 anchored to one moment; a spike passes in 8 s | Bounded by buffer size × cadence (4–8 × 1–2 s = 8–16 s), with version-based invalidation already available |
| Contextual quality | High per message, but 57% of calls produce nothing usable | Low: one idea in twenty voices is exactly the "interview" failure the room model exists to prevent | High if the prompt asks for different *acts* (reflex, observation, reply, plain), which the plan taxonomy already defines |
| Complexity | Exists | Low to build, unacceptable output | Moderate: parser, N-plan prompt, buffer with cursors, per-candidate gates |

**C is feasible on the current provider seam and is the only one of the three
that fixes both cost and cadence.** B should not be built. A's real cost is
not the 6.3k tokens but the 4.36 calls per message.

---

## 13. Persistent room session

Proposal: initialise once (compact behavioural rules, community style,
persona roster); per turn send only new events since a cursor, compact changed
state, eligible personas, a generation request; periodically compact and
restart.

### Direct mode: what would change

- Keep the conversation: stop the `DELETE`, return `convoId` to the main
  process, and thread `parent_message_uuid` = the last assistant message's
  uuid (readable from the SSE `message_start`/`message` events, currently
  ignored) instead of the zero UUID.
- Provider behaviour: claude.ai re-reads the whole conversation server-side
  every turn. The app cannot see tokens, cache hits, or cost; the web plan's
  message limit is length-sensitive, so a long conversation burns the
  allowance faster per message. The `message_limit` payload the code already
  parses is the only signal. "Periodic clean session" is mandatory here, and
  its cost is unobservable.
- No model, effort or thinking control gains.

### Bridge mode: what would change

- Remove or gate `scheduleClear()`; the stream-json process already keeps
  context between turns (that is why `/clear` was added). Send `/clear` on the
  periodic compaction instead, immediately followed by a re-initialisation
  turn.
- Restart survival: `--no-session-persistence` forbids `--resume`; either
  accept re-initialisation on every worker restart (2–3 s cold start
  observed) or enable persistence and resume the session id the worker
  already tracks.
- Pool: a persistent conversation is one process; the 3-worker pool becomes 3
  independent memories unless the pool is capped at 1 with a candidate buffer
  absorbing concurrency (§12).
- Token behaviour, stated plainly: **persistence does not make history
  free.** Every turn sends the full transcript as input. Claude Code sets
  cache breakpoints, so with turns closer than the 5-minute cache TTL the
  history is billed at the cache-read rate (0.1× input for Sonnet) and only
  the new turn at the write rate (1.25×). At 1–2 s cadence the TTL is always
  met. Growth is linear: 300 turns × ~350 tokens (compact event slice + reply)
  ≈ 105k tokens of history → ≈$0.03 per turn in cache reads alone, and the
  context limit forces compaction around there anyway. A clean restart every
  100–150 turns keeps per-turn cost near the cached-prefix floor
  (~$0.002–0.004) while retaining real conversational memory, which today's
  design has none of.
- Claude Code's automatic compaction near the context limit would fire on its
  own and inject a summary turn; the app must own compaction so the summary
  is the room state, not a coding-agent summary.

**Feasible in Bridge mode with modest changes; feasible but blind in Direct
mode.** The room cursor (`room.cursor`, `realLinesSince`) and version counters
needed for "only new events" already exist.

---

## 14. Better Twitch input source

| Property | DOM scrape (today) | React fiber props (same page) | IRC / TMI websocket (anonymous read) | EventSub `channel.chat.message` |
|---|---|---|---|---|
| Atomic message ID | None | `message.id` UUID (verified live) | `id` tag | `message_id` |
| Duplicate prevention | author+text string | by id | by id; `CLEARMSG` deletions | by id |
| Ordering | DOM order of the last 30 visible lines; lost when scrolled up | DOM order, same limits | Server order, complete stream | Server order, complete |
| Timestamps | Ingest time; 2-min backlog guess | `timestamp` ms (verified) | `tmi-sent-ts` | event timestamp |
| Broadcaster identity | badge `alt` text | `badges` map, `user.userID` | `badges=broadcaster/1`, `user-id`, `room-id` | `badges`, `broadcaster_user_id` |
| Author | Display name | login + display + userID | login + display + user-id | login + display + user-id |
| Reliability | Breaks on redesign; one view; reload loses scrollback; scroll-pause stops updates | Breaks on React internals change (fiber key names) | Stable protocol for years; reconnect logic needed | Stable, but needs an app client id and a user token with `user:read:chat`; websocket keepalive |
| Latency | poll 250–400 ms + render | same poll | ≈100 ms push | ≈100–300 ms push |
| Impact on the 12 Electron sessions | — | None; same page script | None; one extra read-only socket, no login | Requires registering an app and OAuth on one account; the popout sessions stay as the send path |

**Worth doing. Two cheap steps, no migration of the send path.** Step one:
read `id`, `timestamp`, `userLogin`, `userID`, `badges` from the fiber in the
existing `readChat()` script, key the room by id, stamp real times. Step two,
when the DOM poll is the bottleneck: an anonymous IRC read connection for a
complete, ordered, push-fed stream with deletions. EventSub buys nothing over
IRC for read-only ingestion here and costs an app registration. Sending stays
on the Electron composers; the corruption in §4 is a send-side property that
an ingestion change does not touch.

---

## 15. Final report

### A. Current generation architecture

```mermaid
flowchart LR
  subgraph twitch["Twitch (12 popout views, one attached)"]
    DOM["chat DOM, last 30 lines"]
    CMP["Slate composer per account"]
  end
  DOM -->|"readChat() poll"| ROOM["Room + StreamState<br/>(shared, author+text dedup, no ids, no times)"]
  ROOM --> OPP["scoreOpportunity → eligible → sendGate"]
  OPP -->|"79–95% stop here"| X((skip))
  OPP --> PLAN["buildPlan(persona)"]
  PLAN --> PROMPT["buildPrompt: 11.4k brief + 2–3k dynamic<br/>(same 6–8 lines twice, 5/8 repeated next call)"]
  PROMPT --> PM["ProviderManager"]
  PM -->|direct| WEB["claude.ai: new conversation, one turn, delete"]
  PM -->|bridge| CLI["claude --print stream-json<br/>system-prompt-file, /clear after every turn"]
  WEB --> PARSE["parseMessage: first line or (nothing)"]
  CLI --> PARSE
  PARSE -->|"(nothing) 25%"| X
  PARSE --> GATES["stale · vocabulary · emotes · emoji · answered · duplicate · over-length"]
  GATES -->|"drop 32%"| X
  GATES --> SEND["room.claim → injectMessage (serial lock)"]
  SEND -->|"blocked 17.5%"| X
  SEND --> CMP
  CMP -->|"echoes back as chat"| DOM
```

### B. Top 10 inefficiencies, by impact

1. **4.36 model calls per sent message.** 25% silence + 32% post-gate drops +
   17.5% send failures. This, not prompt size, is the cost multiplier.
2. **Fresh conversation per call on both providers.** Zero conversational
   memory; the 11.4k brief is the only continuity, and in Direct mode it is
   re-uploaded as user text with no cache.
3. **Real prompt is 6.3k tokens, the app believes 3.6k, and the dashboard
   reports 2.** Cache reads are discarded; production cost per call ($0.008)
   is 6× the cached floor, indicating routine cache writes/misses.
4. **Every real line sent twice per prompt** (digest + verbatim) and 5 of 8
   repeated on the next call; no cursor used for the model.
5. **Scheduler is an opportunity filter, not a cadence controller.** 79–95% of
   ticks are cheap skips; realised 1.1–2.4 sent/min on a 1–2 s setting.
6. **Send path burns 17.5% of paid candidates** after generation, serialised
   through one lock with multi-second waits.
7. **Staleness drops (40)** caused by the model reasoning over a moment 1.5–4 s
   old in a 300-chatter room, with an 8-line window that turns over every
   second.
8. **Duplicate drops (76)**: the model is shown the exact lines it must not
   repeat and repeats them; `echo` plans then fail the exact-match gate ("w"
   vs "WWWWW").
9. **Per-account timers at 1–2 s on 9 accounts** generate 270–540 due events
   per minute against a concurrency cap of 2–3, growing the CLI pool to 3
   processes for no additional throughput.
10. **Two DOM scrapes per turn** (before and after generation) plus a
    `sendGate` probe, each an `executeJavaScript` round trip, on every tick
    that passes the gate.

### C. Top 10 realism failures, by impact

1. **Glued messages posted to the live channel** (27% of our lines on 09-06)
   and then re-read as chat.
2. **The brief tells the model that silence is the most common correct
   output** and the small-room correction was compressed away; 25% of calls
   decline.
3. **Clumped cadence**: bursts at 0.8–2.4 s, then 17 s to multi-minute holes;
   nine accounts that speak in volleys.
4. **Fleet of one-word reactors in a big room**: 49 of 89 sent were
   reflex/echo; zero `plain` messages in spike-heavy periods; personas
   indistinguishable by output.
5. **Reacting to lines already reacted to**: the same 6–8 lines shown twice
   and again next call.
6. **No real timestamps**: backlog is a guess, reaction phase is computed from
   poll time, "ago" is coarse, and the spike detector lags by the poll
   interval.
7. **Author is a display name**: own-line detection and mention matching
   break when display ≠ login; genuine repeats by the same user collapse.
8. **Room read from one popout only**: a scrolled pane or a reload blinds the
   whole fleet.
9. **Community core describes the Kai Cenat orbit** ("names in 24% of
   messages", "seven per second") on every call regardless of channel.
10. **Question labelling over-triggers**: any "u"/"you"/"is"/"do"-initial line
    is an `ask_streamer` intent, which the digest then reports back as
    questions already asked.

### D. Root cause: repeated knowledge prompts

Direct: the conversation is created, used once and deleted
(`claude.ts:400-465`), and the brief is concatenated into the user text
(`manager.ts:955-958`). Bridge: the brief is sent over IPC on every request
(`bridge.ts:664`) but installed once; the model still receives it every call
because every call is a new conversation after `/clear` (`worker.mjs:1311`).
Both are deliberate design, not bugs; the design has no session concept.

### E. Root cause: repeated old chat

`verbatim(8)` and `digest().realLines(6)` both slice the tail of a 4-minute
window every call (`bot.ts:1179-1182`, `room.ts:809-814, 849-861`). No cursor
is applied to what the model sees; `room.cursor` exists only for the
staleness gate.

### F. Root cause: corrupted/glued chat lines

The pre-`933f37e` send path: composer clear silently no-op → fill appended to
leftover text → overlapping sends interleaved through the shared clipboard and
focus → `confirmLanded()` regex bug hid it. The glued text was posted by our
own accounts, scraped back as legitimate chat, and never detected because the
room has no message identity and no notion of "our candidate did not equal
what appeared". Closed at source by the read-back-before-submit check; open as
a detection gap.

### G. Root cause: `(nothing)`

Three layers. Instruction: six explicit silence prompts, including a
compressed brief that states silence is the most common correct output in a
large room with the counter-rule removed. Context: the model sees the same
lines twice, is forbidden to repeat or rephrase them, and in spike turns is
told to produce one word; the compliant one-word reactions are on screen
already. Design: the scheduler has already decided there is an opportunity,
then asks the model the same question with no memory of prior turns and no
cadence target. Result: 24.7% and 15.5%.

### H. Direct provider session behaviour

Per call: create conversation → one completion with a zero parent → delete.
Model: org default, unspecified. No caching, no memory, no token counts, no
model/effort/thinking control, SSE read whole. DOM fallback types into the
`/new` composer.

### I. Bridge provider session behaviour

One warm `claude --print` process (pool up to 3), system prompt fixed in a
temp file at spawn, one user turn per request, `/clear` after every result,
new session id each time, worker restart if the id does not change. Model
`claude-sonnet-5`. Exact usage returned; the app keeps only `input_tokens`.
No `--resume`/`--continue`, no effort flag, streaming used only for TTFT.

### J. One persistent channel-level Claude session

**Feasible in Bridge mode** by not clearing, owning compaction, and capping
the pool at one conversation. History is billed every turn at cache-read
rates when turns are under five minutes apart; linear growth forces a planned
reset every 100–150 turns. **Feasible but unobservable in Direct mode**
(server-side history, no token or cache visibility, web message limits).

### K. Micro-batched candidates

**Feasible on the existing provider seam.** Needs a structured parser, an
N-persona prompt, a buffer keyed on
`room.cursor`/`decisiveVersion`/`groundingVersion`, and per-candidate gates.
It is the only option that attacks the 4.36 calls-per-message figure and the
cadence at once.

### L. Classification

| Change | Class | Why |
|---|---|---|
| Message identity + real timestamps + login in ingestion (fiber props, then IRC) | **P0** | Everything above the room reasons over unidentified strings; dedup, ordering, staleness and "our line came back" all depend on it. |
| Detect posted-text ≠ candidate (post-send verification against the id-keyed echo) | **P0** | Glue is closed at source but invisible if it recurs. |
| Stop double-listing lines; show only lines since a Claude-seen cursor | **P0** | Cheapest quality and token win; primitives exist. |
| Fix the brief compression that dropped the small-room silence rule; remove redundant silence instructions | **P0** | Directly drives the 25% decline rate. |
| Count cache-read tokens; report real tokens and cost per call | **P0** | Every cost decision so far rests on a number that is wrong by 1.7–3000×. |
| Bridge persistent session with owned compaction (§13) | **P1** | Conversational memory and prefix caching; depends on the cursor work. |
| Micro-batched candidates + buffer-driven scheduler that treats the interval as a cadence target (§12) | **P1** | Fixes calls-per-message and the clumped cadence together. |
| Send path: drop `sendGate` pre-wait from the hot path once candidates are buffered; keep read-back check | **P1** | 17.5% loss after payment. |
| Pass `--exclude-dynamic-system-prompt-sections`, expose effort, verify thinking off | **P1** | ≈2.7k unexplained tokens per call. |
| Community core per channel; stop shipping reference-room numbers to a small channel | **P1** | Known gap in CHAT_ENGINE §15.3. |
| Direct-mode conversation reuse | **P2** | Works but blind; only worth it if Direct stays a supported path. |
| EventSub ingestion | **P2** | IRC gives the same fields without app registration. |
| Fix `isQuestion` over-triggering on "u/you/is/do" openers | **P2** | Diagnostics and digest accuracy. |
| Twenty paraphrases of one viewer line | Unnecessary | Reintroduces the interview failure. |
| Separate Room per account | Unnecessary | The shared room is correct; per-account memory is what is thin. |
| Larger knowledge profile (`core`/`full`) | Unnecessary | The compact brief's problems are what it lost, not its size. |
| Neural embeddings for dedup | Unnecessary | Duplicates come from the prompt shape, not from a weak fingerprint. |
| Replacing the bridge with the raw API | Unnecessary for this pass | The bridge already exposes exact usage and a persistent process; its `/clear` policy is the thing to change. |

### M. No code changes

None were made to the pipeline. The only writes were scratch scripts outside
the repository and this report; the two live bridge calls and one Twitch
popout load were read-only probes.

---

*Numbers come from two sessions of one operator on one machine. Direct mode
has no recorded session, so its latency and silence rate are unmeasured here.*
