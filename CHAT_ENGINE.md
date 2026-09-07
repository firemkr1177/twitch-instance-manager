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

**The model's only job is the wording.** Everything else — whether anyone
should speak, who, at whom, how long, how loud, whether a question is on the
table, which stage of a reaction the room is in — is decided locally, cheaply,
before the call, from the room, the stream and the corpus. The model is never
asked to label, classify or explain its own message. Asking it to did what you
would expect: it wrote messages worth labelling.

Two hard rules, enforced in the prompt:

1. **The reasoning is never spoken.** No message may explain, narrate or hint at
   the analysis behind it.
2. **Silence is a legal output.** The model replies `(nothing)` when a real
   viewer would not have typed. So does the scheduler, before the model is ever
   called: a timer expiring is an opportunity to *consider* a message, not a
   reason to manufacture one.

---

## 2. The knowledge base and the prompt compiler

Markdown under `knowledge/`, hand-editable, layered so a different community can
be dropped in without touching the reasoning.

```
SEMANTIC_CHAT.md      universal reasoning       rarely changes
PHRASE_FAMILIES.md    universal intent model    rarely changes
VARIATION.md          universal typing model    rarely changes
SLANG_KNOWLEDGE.md    lexicon                   grows with every scrape
      |
COMMUNITY_STYLE.md    this community only       swap to re-skin the personality
VOCABULARY.md         term tiers                parsed at runtime
profiles/*.json       measured distributions    written by the analyser, never by hand
CHAT_EXAMPLES.md      calibration               reference, never sent
DATASET_NOTES.md      evidence                  reference, never sent
corpus/               raw data                  never sent, never retrieved from
```

The markdown files are the **source of truth**, but not every paragraph belongs
in every inference. `knowledge.ts` is a compiler, not a copier. It builds four
layers:

| Layer | Where | Contents | Changes |
|---|---|---|---|
| A. tiny stable core | system block | is slang appropriate, would silence be natural, the anti-robot list, your position in the room, family selection, casing/punctuation/grammar/shapes/crowd sections of VARIATION | never between messages |
| B. community core | system block | character of the room, the axis settings, supportive-vs-hostile, the vocabulary tiers | never between messages |
| C. relevant knowledge | user block | at most three lexicon entries retrieved for this candidate, plus their near-neighbour pairs | per message, often empty |
| D. dynamic state | user block | persona, stream state, room digest, recent lines, the local plan | per message |

A and B go in the system block, which the bridge caches (see ARCHITECTURE.md
§6). C and D go in the user block.

### Compression

Sections are selected by `## N.` / `### N.M` heading number (`PROFILES.compact`
in `knowledge.ts`) and reduced to their lead sentences: each paragraph and
bullet keeps its first sentence, tables keep their first two columns, and the
`**Measured.**` / `**Corpus.**` commentary is dropped because those numbers are
applied locally by the plan rather than read by the model.

| Profile | System block | Notes |
|---|---|---|
| `compact` (default) | ~11.4 KB, ~2.9k tokens | the compiled runtime prompt |
| `core` | ~35.6 KB, ~8.9k tokens | the older whole-section brief |
| `full` | ~57 KB, ~14k tokens | everything |

Set with `KNOWLEDGE_PROFILE=core` or `full`. Renumbering a heading changes what
gets sent — renumber deliberately.

### Contextual lexicon retrieval

`SLANG_KNOWLEDGE.md` is parsed into an index: every `### \`term\`` entry with its
meaning, fits-when and forced-when, tagged by the situation its section covers
(laughter, disbelief, hype, failure, greeting, request, ...). Per message,
`relevant(situation, recentLines)` scores entries by tag overlap with the plan,
by whether the room is currently using the term, and against the persona's own
recent slang; it returns at most three one-line entries and up to two
near-neighbour rows from §11. Excluded terms are never returned.

Retrieval is skipped outright for plain remarks and questions, and skipped at
random otherwise (`0.25 + slangIntensity × 0.5`), so roughly half of messages are
written with no slang on the table at all. What is retrieved is offered as
"words that might fit, only if one genuinely does; plain language is just as
good". Suggestions are possibilities, not ingredients.

### Where files load from

First match wins: `<userData>/knowledge/`, `<resources>/knowledge/`,
`<repo>/knowledge/`. Modification times are checked before every message; save a
file and the next message uses it.

---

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
profile by the stream's category and the room's energy:

| Profile | Match | Status |
|---|---|---|
| `just-chatting-large` | Just Chatting / IRL, busy or chaotic | **calibrated** (the corpus) |
| `small-conversational` | Just Chatting / IRL, quiet or steady | **uncalibrated**: borrows the corpus numbers; only the documented energy conditioning moves them |
| `gaming` | any other category | **uncalibrated**: borrows the corpus numbers; no cast/name-shout behaviour assumed |

An uncalibrated profile invents nothing. It says so in the diagnostics panel,
and it is replaced the moment a recorded session from the target channel is
appended to it with `analyse-corpus.cjs --session <file> --profile <id> --write`.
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

Every line is tagged `streamer`, `us` or `viewer` (broadcaster badge first, then
login). Lines carry the emote codes that rendered in them. Identity is
author+text, remembered well beyond the retained window so a pruned line cannot
come back as new. The first read of a chat view is a **backlog**, not a burst: it
is spread over the previous two minutes and starts no reaction.

### Derived state

`energy()` (quiet / steady / busy / chaotic from messages per second over 30 s),
`topics()`, `saturation()`, `openQuestions()`, `questionRatio()`, `ourShare()`,
`latestRealLine()`, `activeChatterNames()` — as before.

New: `sinceRealMs()`, `sinceStreamerMs()`, `noveltyOf(text)` (word-set overlap
with the previous ten lines), `realLinesSince(cursor)`, `mentionedRecently(login)`,
`recentTargets()`, `streamerAnswered(author)`, `observedEmotes()`.

### Reaction phase

The knowledge base's reaction chain (trigger, spike, elaboration, pile-on, decay,
callback) has a runtime representation. An **event** starts when several real
viewers react within five seconds at well above the baseline rate, or when one
real line is salient enough by itself (caps, stretching, `!!`/`??`, disbelief
words, an emoji cluster, novelty). The streamer's own line is the trigger, not
part of the crowd. Most lines are neither, and most chat stays ordinary.

```
phase = idle | spike (0–8 s) | elaboration (8–25 s) | decay (25–60 s)
```

`reaction()` also reports salience, how many messages (anyone's) and how many of
ours have followed the event, and whether the pile-on allowance has been used.

### Duplicate detection

Against the whole room, cheapest first:

| Level | Test | Applies to |
|---|---|---|
| exact | identical once stretching and punctuation are stripped | see below |
| near-text | word-set Jaccard ≥ 0.6 | both sides ≥ 3 words |
| semantic | content-word Jaccard ≥ 0.5 | both sides ≥ 3 content words |
| paraphrase | local fingerprint cosine ≥ 0.6 | longer messages and questions only |
| conversational | concept overlap ≥ 0.5 | between two questions only |
| intent repeat | `ask_streamer` / `ask_chat` / `request` / `topic_change` inside our last six | our own side |

**Short reactions are not sentences.** For a one- or two-word candidate the
exact test only counts our own side within ninety seconds, or anyone within
twenty seconds. A real viewer's "lol" from a minute ago does not block ours;
`LOL` is the commonest exact message in the corpus and a room says it many times
a minute.

**Pile-on is convergence, not cloning.** During a spike or elaboration, one
account may echo a real viewer's short token exactly, once per event (`pileOn`
option, marked used). A second echo of the same token, or an echo of our own side,
is a duplicate. Most events never produce a pile-on: the plan chooses `echo` for
roughly a third of spike turns and only when a real viewer's short token exists.

**The local fingerprint** hashes stemmed content words and their character
trigrams into a 256-dimensional vector; cosine similarity survives word order,
inflection and one substituted word. It costs about ten microseconds, needs no
model, no download and no native code, and is never applied to reflexes.
Neural embeddings were evaluated and rejected for this build: the smallest
usable sentence model is ~23 MB quantised plus an ONNX runtime, ~100 MB resident,
and tens of milliseconds per call in WASM — none of which the packaging or the
latency budget justifies for the paraphrase family the trigram vector already
catches.

---

## 8. Opportunity, not interval

The scheduler used to think "timer expired → we should probably manufacture a
message". It now thinks "something changed, or enough time elapsed → there is an
opportunity to consider one → cheap logic decides whether anyone should speak".

`scoreOpportunity()` in `plan.ts` is small and additive, every term testable:

| Signal | Effect |
|---|---|
| a due turn in a live room | base 0.30 (the threshold is 0.25) |
| streamer typed or spoke within 30 s | +0.35 |
| a real viewer's line within 45 s | +0.10 to +0.35 by novelty |
| spike / elaboration / decay | +0.20 to +0.40 by salience / +0.15 / −0.15 |
| the room already reacted (≥ 6 messages, ≥ 1 ours) | −0.25, **hold** |
| our share of the last twelve above 85% | up to −0.10, **hold** |
| we spoke less than half an interval ago | −0.20 |
| quiet room, nothing new since our last message | capped at 0.05 until min(45 s, 4 × interval) has passed, **hold**; after that capped at the base and every hold released |

A **hold** is a deliberate reason to stay silent. Everything else is a
discouragement: it lowers the score without being allowed to switch the room
off, so a turn that nothing is holding is worth at least the base. The
distinction exists because without it a fleet that is most of a small channel
scored 0.30 − 0.10 (share) = 0.20 on every turn and stopped speaking for good.

A quiet room with nothing new gets no conversation invented for it; a long
silence in a small room is eventually broken, because in a small chat a long
silence is conspicuous. A spike scoring ≥ 0.6 before any of our accounts has
reacted justifies **one burst turn** before the interval — one per event, never
sooner than half an interval after our last message. Normal mode stays
conservative.

---

## 9. The message plan

Built locally before the model call (`buildPlan()` in `plan.ts`). It fixes what
kind of chat act fits and leaves the wording to the model. It contains no words
the message must use.

```
speaker         amberyourfav
act             reflex | echo | reaction | observation | reply | question | plain
target          streamer | viewer (named) | room | none
relation        close | moderate | loose        (spike forces close)
lengthClass     one | short | medium | long     + a target word count
questionAllowed only when act = question
phase / energy  from the room
casing          natural | lower | caps | mixed
stretch         yes / no
punctuation     none | natural
emoji           none | optional | cluster
emotes          the observed codes it may use; emoteOnly when the whole line is one
echoOf          the real viewer's token, for a convergence message
situation       tags for lexicon retrieval, plus avoid:<slang this persona used>
versions        room, decisive, grounding, cursor — for the staleness gate
```

### Surface style is empirical

Every dimension is **sampled from the active profile's measured distribution**,
then conditioned. The numbers in the JSON are measurements; the conditioning is
policy, written in one place so it can be read and tested:

| Dimension | Base | Conditioning |
|---|---|---|
| length | the profile's word-count histogram | spike → 75% one word, nothing over three; elaboration → mid-lengths ×1.5; quiet → longer (SEMANTIC_CHAT §1.8/§2.8); busy → tail cut; persona verbosity; questions and replies rarely one word |
| casing | caps 38 / lower 36 / mixed 25 | persona `capsBias`; spike × (1 + salience); questions, plain remarks, replies and quiet rooms lean lowercase; long messages rarely caps; one-word slightly more caps; "mixed" (shift slipped mid-word) only on a hot message, 10% of caps |
| stretching | 26% | persona habit; spike ×1.6; quiet ×0.6; questions ×0.3 |
| punctuation | 5% | questions carry `?` about as often as the corpus (≈ 2.1 / 4.8); persona avoidance |
| emoji | 12% | persona `emoteUsage`; spike/elaboration ×1.4; questions ×0.3; two emoji in this persona's last two messages ×0.25; our realised session rate above 1.5× reference ×0.5; a cluster only in a salient spike |
| emote-only | 7% | only when codes have been observed here; spike ×2; recent codes preferred |
| question | 4.8% question-shaped | `questionBias × 0.2` (quiet ×0.35); never in a spike, never on a saturated topic, never when the room's question ratio is above 25%, never within four minutes of this persona's last question, never when the ledger already answers the room's latest question |
| target | none 45 / room 20 / streamer 20 / viewer 15 | a mention of this account ×4 for viewer; three streamer-directed messages in a row from our side ×0.3 for streamer; spike doubles untargeted |

The plan is rendered as a few short instruction lines with no percentages the
model could hit literally ("one word", "all lowercase; no stretched letters; no
punctuation; no emoji", "a reflex. No thought between the moment and typing.
Nothing clever").

Measured plan output, 3000 samples per condition (`npm run simulate:behaviour`):

| Condition | 1 word | ≤ 3 | ≥ 8 | mean | caps | lower | question | emoji | stretch |
|---|---|---|---|---|---|---|---|---|---|
| corpus reference | 53.6% | 77% | 5.4% | 2.56 | 38.4% | 36.3% | 4.8% | 12.4% | 26.4% |
| steady, idle | 45.9% | 71.6% | 6.8% | 2.98 | 35.7% | 38.2% | 5.2% | 10% | 19.7% |
| spike | 75.8% | 100% | 0% | 1.29 | 43.9% | 31.2% | 0% | 16.3% | 26% |
| quiet | 29.4% | 52.8% | 15% | 4.15 | 20.5% | 52.7% | 8.9% | 7.4% | 10.5% |

The old `sampleLength()` produced 35.9% one-word, 61.8% at three or fewer, 12.1%
at eight or more, mean 3.75 — long against the corpus before any gate touched
it.

### Intent is derived, never asked

The behaviour class is the pre-generation `act` plus a deterministic
post-generation classification of the text (`deriveIntent()`): a question is
`ask_chat` or `ask_streamer` by target and wording, emoji-only is
`emote_reaction`, an echo is `pile_on`, an imperative is `request`, two words is
`react`, a plain remark is `observation`. It exists for repetition control and
diagnostics and is never shown to the model as something to produce.

---

## 10. Prompt assembly

**System block** = the compiled core (A + B above). Unchanged between messages,
cached by the bridge.

**User block**, built in `buildPrompt()`:

1. `You are <login>, one viewer in the Twitch chat for <channel>. Type the one
   message you would type right now, or decide you would type nothing.`
2. `You in particular: <three strongest traits>.` plus a habits line when one
   is pronounced.
3. StreamState brief: title/category, the freshest spoken line, at most four
   established facts, a recent title/category change.
4. The latest real line, quoted verbatim with a coarse age; the streamer version
   adds *"That is fact about this stream. If it corrects something chat is
   saying, that bit is dead."*
5. Energy brief, plus the reaction phase when there is one.
6. `room.digest()` and the last eight lines, our own tagged
   `[one of your accounts]`.
7. This persona's own last two messages, not to be repeated in words or shape.
8. `This message:` — the plan lines, plus *"Say one thing. Never repeat,
   rephrase or re-ask anything above. Never explain."*
9. Retrieved lexicon lines, when any.
10. `Reply with the message text only, exactly as it would appear in chat. No
    label, no quotes, no explanation. If a real viewer would type nothing at this
    moment, reply with exactly: (nothing)`

`parseMessage()` takes the first non-empty line, strips a legacy
`<intent> |` label if one comes back out of habit, strips quotes, and returns
null for any declining phrase.

### Size

| | System | User | Per call |
|---|---|---|---|
| before this pass | 35,616 chars, ~8.9k tokens | ~2,600 chars, ~640 tokens | ~9.5k tokens |
| after | 11,420 chars, ~2.9k tokens | ~1,650–2,000 chars, ~410–500 tokens | ~3.3k tokens |

Measured on the offline harness with `chars / 4`; the bridge reports exact counts
live.

---

## 11. Post-generation gates

In order. Every drop is logged with its reason and counted by kind.

| Gate | Rule | Outcome |
|---|---|---|
| declined | `(nothing)`, `silence`, `skip`, `pass` | stayed quiet |
| stale (grounding) | `stream.groundingVersion` changed since the plan | dropped instantly |
| stale (decisive) | `room.decisiveVersion` changed: a loud real line, a streamer correction, a reaction starting | dropped instantly |
| stale (informative) | ≥ 3 informative real lines arrived, or ≥ 8 low-information ones (≥ 12 for a reflex/echo) | dropped |
| vocabulary | excluded term stripped; < 60% left | dropped |
| emotes | any emote-shaped token not observed in this channel stripped | trimmed |
| emoji control | same emoji as this persona's last two messages stripped; emoji against a no-emoji plan stripped when our realised rate is above 1.5× reference | trimmed |
| answered question | a question whose primary concept the ledger already answers | dropped, fact named |
| duplicate | the levels in §7, with the pile-on allowance for `echo` plans | dropped |
| over-composed | ≥ 6 words against a one-word plan, ≥ 9 against short, ≥ 16 against medium | dropped |

No repair call is ever made. A dropped candidate re-arms quickly (three misses,
then a full interval), so a hole in chat is never longer than the setting.

Staleness is semantic rather than a message count: four new "lol"s do not
invalidate a reflex; one streamer correction invalidates anything.

---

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

Cost in the same session: 1.17 model calls per sent message, ~4.1k input tokens
per sent message, 9% silence, 6% dropped (stale 4, duplicate 11, paraphrase 4,
over-length 0). Before this pass nothing about sent output was measured at all.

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

`npm run simulate:all` runs everything below from `dist/` (build first).

| Suite | Checks | What |
|---|---|---|
| `simulate` | 64 | the original guard suite against an uncooperative model: dedup, vocabulary, staleness, cost shape, room regressions, knowledge, provider routing, opportunity thinning |
| `simulate:timing` | 26 | virtual-clock sessions: intervals honoured in a steady room, a dead room *not* filled at interval rate, one generation in flight (two in a spike), per-account timers |
| `simulate:behaviour` | 140 | **A** plan distributions per condition and the realised sent distribution of a 40-minute session; **B** scenarios — streamer returns, establishes facts, viewer already asked, streamer corrects, gameplay failure spike, pile-on convergence, quiet period, topic change, semantic staleness, viewer joke, streamer answers, ambiguous slang, emote codes, over-composition; **C** fingerprint, intent derivation, identity, metrics warnings, profiles, opportunity, prompt size |
| `test:corpus-overlap --self-test` | 1 | memorisation check: 4-word shingle overlap of generated messages against every corpus line |

Scenario tests assert properties (no answered question re-asked, length class
respected, no excluded vocabulary, no invented fact, the right phase, the right
drop reason), never exact messages.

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
