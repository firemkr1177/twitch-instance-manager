# CHAT_ENGINE

How a generated message is actually written: the knowledge base and how it is
compiled, the corpus profiles it is calibrated against, the stream state, the
room model, the local message plan, the prompt, every gate a candidate has to
survive, and how what reaches Twitch is measured.

Companion document: [ARCHITECTURE.md](ARCHITECTURE.md), which covers the app
around this.

---

## 1. Governing idea

**Nothing retrieves a stored line.** There is no response table, no phrase bank,
no template. The knowledge base teaches the model *why* a viewer says something;
the model constructs every message from scratch.

**The model's only job is the wording.** Whether anyone should speak, who, at
whom, how long, how loud, whether a question is on the table, which stage of a
reaction the room is in, how fresh a candidate still is — all of it is decided
locally, cheaply, before and after the call, from the room, the stream and the
corpus. The model is never asked to label, classify or explain its own message,
and it is never asked whether the turn should exist. Once the scheduler has
chosen to generate, the model writes; `(nothing)` is not a legal output of the
generation contract, and a reply that tries it is counted and discarded.

**One call, several messages.** A batch of plans for several accounts goes
out; several candidates come back; the room's send clock posts them one at a
time and throws away whichever the room has moved past. The figure that
matters is model calls per successful sent message.

Two hard rules, enforced in the prompt:

1. **The reasoning is never spoken.** No message may explain, narrate or hint at
   the analysis behind it.
2. **Silence is the scheduler's decision, not the model's.** A dead room, a
   room our accounts dominate, or a room that already reacted is held locally
   (adaptive cadence) or turned into a different plan (strict cadence). The
   model is only consulted when a message is wanted.

## 2. The knowledge base and the runtime prompt

Markdown under `knowledge/`, hand-editable, layered so a different community can
be dropped in without touching the reasoning.

```
RUNTIME_CORE.md         the standing system prompt, verbatim       curated by hand
communities/<login>.md  channel-scoped notes, verbatim              one per channel
communities/default.md  conservative notes for an unmeasured channel
VOCABULARY.md           term tiers                                  parsed at runtime
SLANG_KNOWLEDGE.md      lexicon                                     parsed for retrieval
      |
SEMANTIC_CHAT.md        universal reasoning        source material, never sent
PHRASE_FAMILIES.md      universal intent model     source material, never sent
VARIATION.md            universal typing model     source material, never sent
COMMUNITY_STYLE.md      the reference community    source material, never sent
profiles/*.json         measured distributions     written by the analyser, never by hand
CHAT_EXAMPLES.md        calibration                reference, never sent
DATASET_NOTES.md        evidence                   reference, never sent
corpus/                 raw data                   never sent, never retrieved from
```

### Nothing is compressed automatically

The previous runtime prompt was compiled from the rich files by keeping the
first sentence of every paragraph. The forensic audit found that this kept
*"in a large chat silence is the most common correct output"* and dropped the
sentence that corrected it for small rooms, and that one edit was a measurable
share of the 25% `(nothing)` rate. A prompt is now edited by a person or not
at all: `RUNTIME_CORE.md` is written as prompt text and sent as it is, and so
are the community notes. The rich files stay the human-readable source of
truth, to be distilled into the core deliberately.

The core covers only what the model needs while writing a line: position in
the room, streamer versus viewer, do not ask what is answered, short and plain,
chat grammar, intensity, variety across accounts, vocabulary restrictions, and
what never to produce. Everything the application decides locally — whether to
speak, who speaks, length, casing, punctuation, emoji, which emotes exist — is
absent. Reference-room statistics are absent.

| | Before | After |
|---|---|---|
| System prompt | 11,420 chars, ~2.9k est. tokens, compiled | ~4.2k chars, ~1.05k est. tokens, verbatim |
| Community text | Kai Cenat orbit on every channel | `communities/<login>.md`, or the conservative default |

### Community notes are channel-scoped

`communities/<login>.md` is used when the app is pointed at that channel;
otherwise `communities/default.md`, which describes nothing it does not know:
no cast, no in-jokes, no emotes. The reference community's notes live in
`communities/kaicenat.md`. The same rule applies to the corpus profiles (§3).

### Contextual lexicon retrieval

`SLANG_KNOWLEDGE.md` is parsed into an index: every `### \`term\`` entry with its
meaning and forced-when, tagged by the situation its section covers. Per batch,
`relevant(situation, recentLines)` scores entries by tag overlap with the
batch's plans, by whether the room is currently using the term, and against
the personas' own recent slang; it returns at most three one-line entries and
one near-neighbour row. Excluded terms are never returned. Retrieval is skipped
for about half of batches, so plain language stays the default.

### Where files load from

First match wins: `<userData>/knowledge/`, `<resources>/knowledge/`,
`<repo>/knowledge/`. Modification times are checked before every batch; save a
file and the next batch uses it. Changing `RUNTIME_CORE.md` or the community
notes changes the bridge worker's system prompt, which restarts the worker and
opens a fresh session epoch.

## 3. The corpus and the profiles

709 messages, pooled from two large personality-driven US Just Chatting rooms:

| Id | Channel | Content | Messages |
|---|---|---|---|
| `kai-24h` | KaiCenat | 24-hour stream, VOD replay scrape | 609 |
| `jason-survival` | jasontheween | "7 day survival", xlsx export | 100 |

Measured by `npm run analyse:corpus`, which writes a dated snapshot into
`knowledge/profiles/just-chatting-large.json`. Snapshots are **appended, never
overwritten**, so drift between scrapes stays visible.

| Metric | Value |
|---|---|
| One-word messages | **53.6%** |
| Three words or fewer | **77.0%** |
| Eight words or more | 5.4% |
| Mean / median words | 2.56 / 1 |
| ALL CAPS / lowercase / mixed | **38.4%** / 36.3% / 25.2% |
| Any of `. , ! ?` | 5.4% |
| Question-shaped | 4.8% |
| Stretching (letter ×3+) | **26.4%** |
| Any emoji | 12.4% |
| Emote-only | 7.1% |
| Room speed | ~8 messages per active second, peak 30 |

### Profiles, not one blended Twitch

The two-channel corpus is not universal Twitch behaviour. `profiles.ts` selects a
profile **by channel first**: a profile whose `match.channels` names the current
login is the only kind that is a measurement of this room.

| Profile | Match | Status |
|---|---|---|
| `just-chatting-large` | channels `kaicenat`, `jasontheween` | **calibrated** (the corpus) |
| `generic` | any channel without a profile of its own | a **conservative prior**, not a measurement: shorter, quieter, fewer caps and stretches than the corpus |
| `small-conversational`, `gaming` | kept for their notes | resolve to the prior until they have a snapshot |

An unmeasured channel no longer borrows the Kai Cenat numbers. It is replaced
the moment a recorded session from the target channel is appended to a profile
that lists the channel, with `analyse-corpus.cjs --session <file> --profile <id> --write`.
**That dataset is worth more than any amount of generic Twitch chat.**

### What was deliberately discarded

System messages, bot commands and cheer syntax, page chrome, zero-width padding
(a duplicate-filter bypass trick), keyboard mash, slurs and personal cruelty,
identity markers. Kept because they are the signal: chant degradation,
uncorrected typos, name misspellings, emote walls.

### Known gaps

Two channels, one social scene; thin vocabulary tail; sampled windows that
over-represent busy moments (**real streams are quieter**); no streamer audio in
the reference corpus; VOD replay (deleted messages missing).

---

## 4. Vocabulary tiers

`VOCABULARY.md` is parsed into three tiers.

| Tier | Effect |
|---|---|
| Preferred | Named to the model (the first eighteen in compact mode; retrieval brings the rest when they fit) |
| Uncommon | Allowed; scored down in retrieval |
| Excluded | Never sent, never retrieved. Enforced **locally after generation** |

`sanitise()` strips an excluded term rather than rejecting outright; if less
than 60% of the message survives, the candidate is dropped.

Three exclusion categories: generic-Twitch stereotype (`KEKW`, `Pog`, ...),
generic slang absent from the corpus (`fr`, `goated`, `cooked`, ...), and
wrong-channel emote codes.

### Emotes: only what rendered here

The excluded list is the safety net; the rule is stronger than the list. When
chat is read, every `<img>` that rendered as an emote contributes its code to a
**session cache of emotes observed in this channel** (`room.observedEmotes()`),
persisted to `<userData>/emotes-<channel>.json` and revalidated by being seen
again. Only those codes are offered to the model ("emote codes that exist in this
channel, if one fits; none is fine"), and after generation **any token shaped
like a channel emote that has not rendered here is stripped**, whether or not it
is on the excluded list. A code from another corpus can never reach chat.

---

## 5. Personas

Identity is the **Twitch login**, not the slot. `personaFor(login, slot)` seeds
a deterministic PRNG from the login, so the same account is the same participant
whichever slot it is signed into; a slot with no login yet uses `slot:N`.

Three layers, kept apart:

| Layer | Contents | Lifetime |
|---|---|---|
| baseline traits | thirteen probability biases (`talkFrequency`, `questionBias`, `replyToChat`, `topicStart`, `verbosity`, `slangIntensity`, `emoteUsage`, `sarcasm`, `friendliness`, `teasing`, `reactionIntensity`, `capsBias`, `familiarity`), each `centred()` so values cluster near the middle | permanent |
| typing habits | apostrophes, stretch tendency, abbreviation, punctuation avoidance, one or two preferred emoji from the room's own set, zero to two habitual shortenings | permanent |
| session mood | a small offset per trait (±0.12) drawn when auto mode starts and drifting slowly (±0.04 every ten minutes, bounded); every opportunity adds a further ±0.08 wobble | per session |

`effectiveTrait()` is what the plan reads. A person's most identifiable
characteristic emerges statistically over many messages; no single message is
forced to display it. `describePersona()` names only the three traits furthest
from centre; casing is deliberately not among them — it is decided per message
by the plan. `describeHabits()` adds one short line only when a habit is actually
pronounced.

Typos are never injected. Habits are subtle and consistent (skips apostrophes;
shortens to u / ur / rn; never ends with a full stop), which is what makes a
voice recognisable, where random corruption looks synthetic.

### Runtime memory

A tiny `PersonaMemory` per login: the last five messages, the last topic, the
last question and when, who mentioned them, the last six style choices, slang
tokens used and when, the last six behaviour classes. It is used locally — to
refuse a second question inside four minutes, to keep a favourite word out of
the retrieval hints, to notice an emoji on consecutive messages — and reaches the
prompt as at most one line ("your own last messages, not to be repeated in words
or in shape").

---

## 6. StreamState

What is authoritatively known about the stream, separate from what chat says
about it. Nothing here calls a model.

| Input | Source | How |
|---|---|---|
| title, category, live, viewers | the same public GraphQL query the Twitch page uses to draw its own header, run from inside a chat view | polled once a minute while auto mode runs |
| streamer's typed lines | chat | every streamer line is an utterance and a fact source |
| streamer's spoken lines | **optional** transcript file (`transcriptFile` in config.json, or `CHATTER_TRANSCRIPT_FILE`) | tailed once a second; each line is `{"t": ms, "text": "..."}` or plain text |

The transcript is an interface, not a bundled transcriber: any local tool that
appends lines to a file feeds the app. The ideal pipeline — stream audio, local
transcription, short timestamped utterances, StreamState — needs only the first
two stages to exist outside the app.

### The fact ledger

A very small ledger, not an ontology. Coarse extractors over the streamer's own
words produce entries like:

```
trip.location = italy      source streamer   fact
trip.company  = friends    source streamer   fact
quality       = tuff       source streamer   fact
absence       = back       source streamer   fact
music         = not music  source streamer   fact (negated)
activity      = Minecraft  source metadata   inference
```

Three grades, kept apart on purpose:

| Grade | Means |
|---|---|
| **fact** | the streamer established it (typed, or spoken through the transcript) |
| **inference** | the room most likely believes it (metadata) |
| **claim** | a viewer said it; nobody confirmed it |

A viewer claim never displaces a fact, and claims never reach the prompt. A later
streamer line replaces the fact on the same subject. Facts expire (twelve
minutes; claims four).

The ledger is used to prevent asking what was answered: a generated question's
**primary concept** (question word first, marker count otherwise) is looked up
against established facts, and a hit drops the candidate with the fact named. A
question the facts do not answer ("where were you" after "im back") goes
through.

### Versions

`version` bumps on every change. `groundingVersion` bumps only on decisive
changes: a spoken utterance, a streamer line that establishes or denies
something, a title or category change. The staleness gate compares the
grounding version the plan was built against with the current one.

### What reaches the prompt

Stream identity (title, category), the freshest spoken utterance if any, at most
four established facts, and a recent title/category change. Never a transcript
dump, never claims.

---

## 7. The room model

`Room` in `room.ts`. Deterministic bookkeeping, no model calls.

### Ingest

Every line arrives with Twitch's own identity when the page's props can be
reached (ARCHITECTURE.md §4): message id, server timestamp, login, user id,
badges, historical flag, reply parent, deleted flag. The room keys lines by id;
a line with no id is keyed by author+text and marked `identity: "dom"`. Every
line is tagged `streamer`, `us` or `viewer` (broadcaster badge first, then
login). Historical scrollback never starts a reaction. Deleted lines drop out.

### Claims and echoes

`claim()` records what one of our logins is about to post. When that login's
line comes back through the scrape it is matched against the pending claim:
`verified` (the line inherits the plan, slot and anchor), `mismatch` (the claim's
text with other text attached: a send-integrity failure), or `unclaimed` (typed
by hand). Claims that never echo expire after 25 s and count as unverified.

### Derived state

`state()` is the compact view the planner and the prompt both read: energy
(quiet / steady / busy / chaotic from messages per second over 30 s), reaction
phase and salience, active chatters, our share, topics, open questions,
covered concepts, saturation, question ratio.

For the model: `snapshotLines(n)` opens a fresh session epoch;
`eventsSince(seq, limit)` is the delta after the model-seen cursor, with older
lines summarised as a count. Nothing is listed twice; the old `digest()` and
`verbatim()`, which printed the same six lines in two places, are gone.

For the planner: `recentRealLines()` with ids are the anchor pool;
`anchorsUsed()` is the set of real lines our recent messages already responded
to; `realLinesSince(cursor)` and `isLowInformation()` feed semantic staleness.

### Reaction phase

An **event** starts when several real viewers react within five seconds at well
above the baseline rate, or when one real line is salient enough by itself. The
streamer's own line is the trigger, not part of the crowd.

```
phase = idle | spike (0–8 s) | elaboration (8–25 s) | decay (25–60 s)
```

`decisiveVersion` bumps on a loud real line, a streamer correction, or a
reaction starting; candidates check it (§11).

### Duplicate detection

Against the whole room, cheapest first, unchanged in substance:

| Level | Test | Applies to |
|---|---|---|
| exact | identical once stretching and punctuation are stripped | our own side within 90 s, anyone within 20 s, for one- or two-word candidates; everyone otherwise |
| near-text | word-set Jaccard ≥ 0.6 | both sides ≥ 3 words |
| semantic | content-word Jaccard ≥ 0.5 | both sides ≥ 3 content words |
| paraphrase | local fingerprint cosine ≥ 0.6 | longer messages and questions only |
| conversational | concept overlap ≥ 0.5 | between two questions only |
| intent repeat | `ask_streamer` / `ask_chat` / `request` / `topic_change` inside our last six | our own side |

**Pile-on is convergence, not cloning.** During a spike or elaboration, one
account may echo a real viewer's short token exactly, once per event.

`isQuestion()` no longer treats every line opening with "u" / "you" / "is" /
"do" as a question; it needs a question-shaped continuation. The old rule
labelled half of all address as questions and reported them back to the model
as "questions already asked".

## 8. Cadence, not opportunity

The scheduler used to score an "opportunity" on every tick and then ask the
model, separately, whether a viewer would type. Both said no often enough that
79–95% of ticks ended for free and a quarter of the paid calls came back
`(nothing)`. Then one tick drove ingest, generation and dispatch together,
which left the interval still reading as "check whether we should maybe
speak" — a saturated beat stopped the clock rather than changing the plan.

Now there are three loops with three clocks, and only one of them is the
operator's setting.

| loop | cadence | responsibility |
|---|---|---|
| room | 250 ms floor, event-driven downstream | ingest, StreamState, topics, facts, questions, reaction phase, energy, saturation, candidate invalidation, refill evaluation. Never calls the model. |
| generation | triggered by room events, sends, batches and starvation; 300 ms heartbeat | keep enough fresh valid candidates that the send loop never waits on Claude. Single-flight. |
| send | `minInterval`–`maxInterval` | one message per interval, across the whole fleet |

### What the room means, and what the clock does about it

`assessRoom()` reads the room once and returns both readings:

| Signal | adaptive | strict |
|---|---|---|
| a real person typed within 45 s (or 4 × the interval) | active | — |
| the streamer typed or spoke within 60 s | active | — |
| a spike or elaboration is running | active | — |
| the room already reacted (≥ 8 messages, ≥ 3 ours) | hold | `avoid.currentBeat`: no reflex, no echo, the beat's line leaves the anchor pool, the batch takes another thread |
| the topic has been worked over | (content only) | `avoid.topic`: the prompt is told to move on; no question is forced in its place |
| our share of the last twelve above 85% | hold, until real people have been quiet for the patience window | `avoid.preferMove` |
| nothing new since our last message | hold, for at least 45 s (8 × the interval), then one message breaks the silence | — |

**Adaptive** is the realism-first mode: the room may pause the clock, and the
panel says so as "Adaptive hold — room already reacted". **Strict** is the
cadence-first mode: the same finding re-aims the batch and the clock keeps
running, and the panel says "Room: current beat saturated · choosing another
thread" next to "Send: next send in 1.2s". A semantic condition is never a
strict send blocker; the hard blockers are auto mode off, no slots, no
signed-in slot, no chat read yet, `minChatters`, a provider that is both
unavailable and has left the buffer empty, an empty buffer, no eligible
account, Twitch's own refusal, and a send-integrity failure.

### The anchor

The interval anchors to the message that **landed**, never to the start of a
turn, of generation or of composer probing. The clock sets a landing target
(`landed + min + rand(max − min)`) and starts the next attempt one measured
dispatch median early, so probing and typing sit inside the gap rather than on
top of it. The lead is capped at the interval floor — the largest value that
can never pull an attempt earlier than the message that just landed. Capped at
half that, a 900 ms composer against a 1–2 s setting measured 1.93 s mean; at
the floor it measures 1.52 s, the same as a 100 ms composer.

### Starvation

If the send clock comes due with nothing valid: one refill request is started
or refocused (never one per starved slot), the panel says "Waiting for
candidates", the clock re-tests every 40 ms and sends the moment a candidate
lands. Episodes and their duration are counted (`starvation`, `starvationMs`,
`starvationMaxMs`) so the batch size and refill threshold can be judged.

### Measured (`npm run bench:cadence`, strict 1–2 s, 16 accounts, fake Twitch)

| room | composer | mean | p50 | p95 | inside 1–2 s | starvation | calls / message |
|---|---|---|---|---|---|---|---|
| active | ideal (120 ms) | 1.52 s | 1.50 s | 1.98 s | 97.7% | 1 episode | 0.36 |
| active | realistic (300–800 ms) | 1.56 s | 1.54 s | 2.12 s | 86.3% | 1 episode | 0.38 |
| reacted | ideal | 1.56 s | 1.56 s | 1.98 s | 96.3% | 1 episode | 0.41 |
| dead | ideal | 1.64 s | 1.58 s | 2.28 s | 90.4% | 3 episodes | 0.66 |

In the same reacted room, adaptive posts 10.0/min against strict's 38.4/min,
with 89 semantic holds all reading "room already reacted" and 112 strict
reroutes on the other side of the switch. The residual outside the band with a
realistic composer is that composer's own variance (±250 ms around its median),
which cannot be predicted before committing to a send; the mean does not drift.

## 9. The batch plan

Built locally before the model call (`buildBatch()` in `plan.ts`): four to
eight plans, at most one per account while accounts are free, coordinated
through the shared room so they respond to different things.

```
planId          p1k
login / slot    amberyourfav / 5
act             reflex | echo | reaction | observation | reply | question | plain
anchor          the real line this responds to (id, text, streamer|viewer), or none
target          streamer | viewer (named) | room | none
lengthClass     one | short | medium | long     + a target word count
casing          natural | lower | caps | mixed
stretch / punctuation / emoji / emotes / emoteOnly / echoOf   as before
freshness       moment (8 s) | beat (25 s) | topic (60 s) | ambient (90 s)
expiresAt       createdAt + the freshness TTL
versions        room, decisive, grounding, cursor — for invalidation
```

### Coordination

- **Anchors are distinct.** Real lines our recent messages already responded
  to are excluded (`anchorsUsed`); each reply or reaction in a batch takes a
  different line; the streamer's freshest line is preferred for reactions.
- **One question at most**, and none when the room's question ratio is high,
  the topic is saturated, the ledger already answers the latest question, our
  own side asked within the last eight of our messages, or viewers have open
  questions (three times in four). It goes to the persona most inclined to ask
  that has not asked in four minutes.
- **Replies** go to the persona who was mentioned, else the one most inclined
  to talk to chat.
- **Spike**: half the batch is reflexes that may converge on the event, one may
  echo a real viewer's short token, the rest elaborate. Elaboration: an
  observation, a reaction, a reply, then plain remarks. Idle or decay: react to
  the streamer if fresh, reply to a viewer if one said something addressable,
  maybe one question, then reactions, observations and plain remarks.
- **Accounts are the roster**: most idle and most talkative first, and only
  those that will be off their cooldown by the time the batch could arrive.

### Surface style is empirical

Every dimension is sampled from the active profile's measured distribution and
conditioned on energy, phase, act and persona, exactly as before (length
buckets, casing, stretching, punctuation, emoji, emote-only). The plan is
rendered as one compact line per plan with no percentages the model could hit
literally: `p1k · as amberyourfav · react — a viewer said "the lighting is way
better" · 2 words · lowercase, no punctuation, no emoji, not a question`.

### Intent is derived, never asked

The behaviour class is the pre-generation `act` plus a deterministic
post-generation classification of the text (`deriveIntent()`), used for
repetition control and diagnostics only.

## 10. Prompt assembly

**System block** = `RUNTIME_CORE.md` + the community notes, verbatim. Fixed for
the life of a worker.

**User block**, built by `buildBatchPrompt()`, in one of two shapes:

- **snapshot** — opens a fresh session epoch (or serves Direct mode, which has
  no session): the channel and its last fourteen lines.
- **delta** — continues a session: only the lines after the model-seen cursor,
  at most forty, older ones as `(N older lines skipped)`.

Then, in both shapes: the compact state (stream title and category, energy and
phase, the streamer's freshest spoken line, at most four established facts,
open questions not to re-ask, a recent title change); our accounts' recent
lines; the emote codes that exist here (or "use none"); retrieved lexicon lines
when any; the plans, one line each; and the output spec:

```
Return JSON only, no prose: {"candidates":[{"planId":"…","text":"…"}]}
with one entry per plan, text exactly as it would appear in chat.
```

`parseBatch()` tolerates fences and stray prose around the JSON, is strict
about the shape inside it, drops entries for unknown plans, strips wrapping
quotes, caps at 500 characters, and counts any attempt to decline as
`declined` rather than a message.

### Size

| | Before this pass | After |
|---|---|---|
| system | 11,420 chars, ~2.9k est. tokens | ~4.2k chars, ~1.05k est. tokens |
| user, one message | 1,950–3,200 chars | — |
| user, snapshot batch of 6 | — | ~2,000–2,600 chars |
| user, delta batch of 6 | — | ~1,200–2,000 chars |
| real prompt as the CLI reports it | 6.3k tokens per message | see §14 |

## 11. Candidate buffer, invalidation and the safety nets

Generation is decoupled from sending. Candidates wait in `CandidateBuffer`
(`candidates.ts`) and the room clock takes one per interval. A refill starts
when the valid depth falls to `refillDepth` (2, or enough to cover one p95
model call at the configured cadence). A failed candidate never triggers a
model call by itself.

### Intake (at generation)

| Gate | Rule | Outcome |
|---|---|---|
| vocabulary | excluded term stripped; < 60% left | dropped |
| emotes | any emote-shaped token not observed in this channel stripped | trimmed |
| emoji control | same emoji as this persona's last two messages stripped; emoji against a no-emoji plan stripped when our realised rate is above 1.5× reference | trimmed |
| in-batch duplicate | two plans came back with the same text | second dropped |
| over-composed | ≥ 6 words against a one-word plan, ≥ 9 against short, ≥ 16 against medium | dropped |

### Invalidation (in the room loop, when the room or the buffer changed)

| Reason | Rule |
|---|---|
| expired | past the freshness TTL |
| account-unavailable | the account signed out |
| grounding-changed | a streamer fact was established and this is a question, a streamer-directed line, or a reaction to the streamer |
| moment-passed | a decisive line arrived and this reflex is older than 3 s (a reaction, 12 s) |
| anchor-gone | the line it responded to was deleted |
| answered / already-asked | the ledger answers the question, or a viewer asked the same thing |
| stale-context | too many informative real lines since the plan (reply 6, observation and reaction 10, question 12, plain 16) |
| duplicate | the room duplicate test (§7) now fails |
| unknown-emote | an emote code that has not rendered here |

Low-information lines never invalidate anything on their own.

### Safety nets (at dispatch)

The two checks that depend on the exact moment: a question the ledger now
answers, and the room duplicate test against lines that arrived since the last
prune. Both are expected to fire rarely; the buffer and the planner are what
keep candidates alive, and post-generation rejection is measured as a share of
generated candidates.

## 12. Measuring what reached Twitch

Sampling a realistic plan proves nothing about the messages that land: every
gate after generation alters the population. `metrics.ts` measures **sent**
messages with exactly the definitions `analyse-corpus.cjs` applies to the corpus,
over a rolling 200-message window and the whole session, and compares them to
the active profile.

Reported (diagnostics panel tooltip, `BotStatus.realised`, and the behaviour
suite): one-word, ≤ 3, ≥ 8, mean/median words, caps / lower / mixed,
punctuation, question, stretch, emoji, emote-only; model calls per sent message,
input and output tokens per sent message, latency p50/p95, cheap skips,
considered turns, silence rate, dropped rate, stale rate, duplicate rate,
semantic-duplicate count, over-length count.

**Warnings**, distribution-level, wide tolerances, minimum sample 25: question
rate materially above reference; long-message tail too large; one-word share
below; caps materially below or above; punctuation above; emoji above; stretching
below or above; mean length doubled. They never force the next message.

**Session quality** patterns: consecutive questions; consecutive
streamer-directed messages; a persona asking repeatedly; a persona leaning on one
slang token; a caps caricature, or a persona that never uses caps; topic
fixation; excessive hype; no plain low-energy message in the last twenty;
persona styles collapsing together. Diagnostics, not rules.

Realised output over a 40-minute steady simulated session with a plan-following
model (`npm run simulate:behaviour`, part A2):

| | 1 word | ≤ 3 | ≥ 8 | mean | caps | lower | punct | question | stretch | emoji |
|---|---|---|---|---|---|---|---|---|---|---|
| reference | 53.6% | 77% | 5.4% | 2.56 | 38.4% | 36.3% | 5.4% | 4.8% | 26.4% | 12.4% |
| realised | 39.4% | 73.4% | 4.1% | 2.84 | 26.1% | 73.9% | 2.8% | 7.3% | 14.2% | 5.0% |

Cost is batch-aware: model calls per sent message, prompt tokens per sent
message (uncached input + cache writes + cache reads), cost per sent message,
candidates per call, valid per call, sends per call, invalidations by reason,
starvation (a dispatch slot that found the buffer empty), and the gap
distribution between sends. See §14 for the replay figures.

---

## 13. The aligned dataset

While auto mode runs, `recorder.ts` writes one JSON event per line to
`<userData>/sessions/<channel>-<date>.jsonl` (on by default; `recordSessions` in
config.json):

```
meta       t, channel, title, category, live
chat       t, author, text, role (streamer|viewer|us), ours, emotes
utterance  t, text, via (chat|voice)
sent       t, slot, identity, text, act, intent, target, phase, lengthClass, casing, tokens, latency
decision   t, outcome, reason, candidate     (non-sent outcomes)
```

Raw data, kept apart from the runtime knowledge base. It establishes
**event → chat response**, not merely chat text. Copy a session into
`knowledge/corpus/sessions/` and:

```bash
node apps/desktop/scripts/analyse-corpus.cjs --session <file.jsonl> --profile small-conversational --write
```

appends a dated snapshot to that profile — the moment it stops being
uncalibrated.

---

## 14. Evaluation

`npm run test:pipeline` runs 61 checks from `dist/` (build first): message
identity, echo verification, batch parsing, batch planning, candidate
invalidation, the runtime prompt and profile selection, then three scheduler
properties on a virtual clock with a fake model (p50 1.5 s, p95 2.7 s, the
forensic baseline) and a fake Twitch: strict 1–2 s produces roughly one
dispatch per interval with several sends per model call; a glued composer is
caught as an integrity error on every occurrence; adaptive cadence stays quiet
in a dead room while strict keeps talking.

`npm run replay -- <session.jsonl>` replays a recording through the real
pipeline. `npm run bench:chatter -- <session.jsonl> --configs …` does the same
in real time against the real Claude Code worker, per effort and lean-prompt
configuration. The forensic baseline (yonnajay 2026-09-07, 9 accounts, 1–2 s):
4.36 model calls per sent message, 24.7% `(nothing)`, 32% post-gate drops,
17.5% blocked sends, 1.1 sent per minute. The replay and benchmark results for
the new architecture are recorded in `CHATTER_REDESIGN.md`.

Scenario tests assert properties (no answered question re-asked, one question
per batch, distinct anchors, the right invalidation reason), never exact
messages.

### Blind review

```bash
node apps/desktop/scripts/export-blind-review.cjs --generated <session.jsonl> --count 40
```

mixes generated messages with real ones (the target channel's own recordings
when they exist, the reference corpus otherwise), shuffled and unlabelled, into
`blind-review.txt` and a `blind-review.review.csv` for a reviewer to mark
`real | generated | unsure` and tag `too_long, too_polished, wrong_context,
forced_slang, overreaction, repetitive, stale, bot_like`. `--score` reports
accuracy (50% is indistinguishable) and the tag counts per truth. This is the
benchmark that matters; a model grading a model is supplemental.

---

## 15. Known realism gaps

Recorded so they are not rediscovered.

1. **No audio yet.** StreamState accepts a transcript, and nothing in the app
   produces one. Without it, on a channel where the streamer talks but rarely
   types, the room is grounded only by title, category and viewers' reactions.
   This is the single largest remaining gap.
2. **Uncalibrated profiles.** The small-conversational and gaming profiles borrow
   the busy Just Chatting numbers; only energy conditioning moves them. A few
   recorded sessions from the target channel fix this.
3. **Community core describes the reference room.** `COMMUNITY_STYLE.md` is the
   Kai Cenat orbit — a party with a cast. On a small solo channel its "names in a
   quarter of messages" instinct is wrong, and it is the file to swap.
4. **Realised caps and stretching run under the reference** (26% and 14% against
   38% and 26%) even with a compliant model, because questions, plain remarks and
   quiet rooms are conditioned lowercase and the steady fixture is mostly those.
   Whether that is right for a small room is exactly what an uncalibrated profile
   cannot say.
5. **Callbacks** are still the model's job. The room tracks topics and the ledger
   tracks facts, but nothing selects "a joke from six minutes ago that would land
   now".
6. **The fingerprint catches paraphrases with a shared root**, not synonyms
   ("how long" / "how many days" is caught by the concept map, not the vector).
7. **Reply threads** are read from `@mentions` only; Twitch's reply-to UI is not
   parsed.
8. **Emote observation depends on the DOM shape** (`img.chat-image`, an
   `/emoticons/` src). A Twitch redesign silently empties the cache, which fails
   safe: no codes are offered.
9. **Message identity depends on React internals.** The id, timestamp and login
   are read from the chat line's fiber props. A Twitch redesign that renames
   them silently drops the room back to author+text identity, which fails
   safe but loses echo verification's precision. An anonymous IRC read
   connection would remove the dependency; see CHATTER_FORENSICS.md §14.
10. **Strict cadence in a dead room** asks the model for variety about nothing.
    The duplicate gates hold, but the realised output narrows; that is the
    operator's choice and is reported as such.

---

## 16. Adding a new scrape or session

1. Raw exports go in `knowledge/corpus/` (scrapes) or `knowledge/corpus/sessions/`
   (app recordings). Neither is ever sent to the model or retrieved from.
2. Run `analyse-corpus.cjs` for the source; **append** a snapshot to the matching
   profile with `--write`. Never overwrite a snapshot.
3. If the source is a different kind of room, add a profile JSON (see the three
   existing ones) with `calibrated: false` until it has its own snapshot.
4. Re-run the presence/absence checks in `DATASET_NOTES.md`. A term moving from
   absent to present is the trigger for a `SLANG_KNOWLEDGE.md` entry; one that
   stays absent goes on the exclusion list.
5. New vocabulary gets the full field set — meaning, tone, fits-when,
   forced-when, intensity, near-neighbours — because that is what retrieval
   reads.
6. A different kind of channel gets a **new** `COMMUNITY_STYLE` file; the
   universal layers should need no changes.
7. Run `npm run build && npm run simulate:all` and `test-corpus-overlap.cjs`
   against a real session before trusting the change.
