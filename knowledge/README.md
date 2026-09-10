# Chatter Knowledge Base

A language-and-reasoning knowledge base for the Twitch chatter personality system.
It exists to teach a model **why** a viewer says something, not to give it a list of
lines to pick from. Nothing here is a response table. Every file is meant to be read,
edited by hand, and extended as more scraped chat arrives.

## Files

| File | Responsibility |
|---|---|
| `RUNTIME_CORE.md` | **The standing system prompt, sent verbatim.** Curated by hand from the rich files below: only what the model needs while writing a line. Edit it as prompt text. |
| `communities/<login>.md` | Channel-scoped notes, sent verbatim after the core when the app is pointed at that channel. `communities/default.md` is the conservative fallback; `communities/kaicenat.md` describes the reference community. |
| `SEMANTIC_CHAT.md` | How to read a situation before writing anything. The internal reasoning pipeline, emotional/ironic modes, silence, momentum, anti-overreaction. Universal. |
| `PHRASE_FAMILIES.md` | Intent families (disbelief, mockery, hype, …) with intensity ladders. What each rung *means*, not phrases to copy. Universal. |
| `SLANG_KNOWLEDGE.md` | Term-by-term semantics: meaning, tone, when it fits, when it sounds forced, near-neighbours that are **not** synonyms. Mostly universal, dataset-grounded. |
| `VARIATION.md` | Orthography as tone: caps, stretching, punctuation, fragments, typos, length. How the same intent changes meaning through typing. Universal. |
| `COMMUNITY_STYLE.md` | What makes **this** community sound like itself rather than generic Twitch. Swap this file to change personality. |
| `VOCABULARY.md` | Preferred / uncommon / excluded term tiers. Parsed at runtime: preferred and uncommon are named to the model, excluded is enforced locally after generation. Swap alongside `COMMUNITY_STYLE.md`. |
| `CHAT_EXAMPLES.md` | Worked examples: event -> interpretation -> which styles fit, which are wrong, and why. |
| `DATASET_NOTES.md` | Measured statistics from the scraped corpus, provenance, and what was deliberately discarded as noise. Update when new chat is added. |
| `profiles/*.json` | Corpus profiles: dated measurement snapshots per kind of room, written by `scripts/analyse-corpus.cjs`. The runtime samples surface style from these. Never edited by hand, never overwritten — snapshots are appended. |
| `corpus/` | Raw scrapes, and `corpus/sessions/` for aligned recordings the app wrote. Evidence only: never sent to the model, never retrieved from. |

## Layering

```
SEMANTIC_CHAT.md      universal reasoning       (rarely changes)
PHRASE_FAMILIES.md    universal intent model    (rarely changes)
VARIATION.md          universal typing model    (rarely changes)
SLANG_KNOWLEDGE.md    lexicon                   (grows with every scrape)
      |
COMMUNITY_STYLE.md    this community only       (swap to re-skin the personality)
CHAT_EXAMPLES.md      calibration               (grows with every scrape)
DATASET_NOTES.md      evidence                  (append per scrape)
```

Universal layers must never gain channel-specific names, emote codes or in-jokes.
Anything tied to one streamer, one cast, or one running joke belongs in
`COMMUNITY_STYLE.md` so a different community can be dropped in without touching the
reasoning.

## Using it at runtime

**This is live.** `apps/desktop/src/main/knowledge.ts` loads these files and puts the
selected sections in front of every generated message; `bot.ts` appends the situation
(voice, room pace, engagement distance, recent chat, the account's own recent messages).
Nothing retrieves a stored line — the model constructs each message.

### Where the files are read from

First match wins:

1. `<userData>/knowledge/` — edit an installed copy without touching the install.
   On Windows that is `%APPDATA%/Twitch Instance Manager/knowledge`.
2. `<resources>/knowledge/` — what ships in the installer.
3. `<repo>/knowledge/` — running from source.

**Edits are picked up live.** Modification times are checked before each message; save
a file and the next message uses it. No restart, no rebuild.

### What is sent

`RUNTIME_CORE.md` and one community file, verbatim, as the system prompt. Nothing
else in this directory reaches the model except at most three lexicon entries
retrieved per batch from `SLANG_KNOWLEDGE.md` and the excluded list from
`VOCABULARY.md`, which is enforced locally after generation.

There is no compiler any more. The old one kept the first sentence of every
paragraph, which turned "in a large chat silence is the most common correct
output … a small chat is the opposite" into its first half. The rich files
(`SEMANTIC_CHAT.md`, `VARIATION.md`, `PHRASE_FAMILIES.md`, `COMMUNITY_STYLE.md`)
are source material for a person distilling the runtime core, and they should
be edited when the reasoning changes; the core should be edited when the
model's behaviour should change.

### Profiles and sessions

`profiles/*.json` hold the measured distributions the runtime calibrates surface
style against (length, casing, punctuation, stretching, questions, emoji,
emote-only, timing). `just-chatting-large` is measured from the corpus; the
others are marked uncalibrated and borrow its numbers until a recorded session
from the target channel is appended:

```bash
node apps/desktop/scripts/analyse-corpus.cjs --session corpus/sessions/<file>.jsonl --profile small-conversational --write
```

The app writes those sessions itself while auto mode runs (`<userData>/sessions/`).
They align chat with title, category, the streamer's own lines and our own
messages' plans — event → response, not just text — and are the single most
valuable thing to collect.

### The two hard rules

1. **The reasoning is never spoken.** Enforced in the prompt: no message may explain,
   narrate or hint at the analysis.
2. **Silence is a legal output.** The model replies `(nothing)` when a real viewer
   would not have typed, and the bot posts nothing and counts it as "stayed quiet" in
   the status panel. A system that must always speak will always sound botted.

## Adding more scraped chat

1. Drop the raw export under `knowledge/corpus/` with its source and date.
2. Re-run the measurements in `DATASET_NOTES.md` and append a new row per statistic
   rather than overwriting — drift between streams is itself signal.
3. New vocabulary goes into `SLANG_KNOWLEDGE.md` with the full field set. If a term is
   only meaningful in this channel, it goes to `COMMUNITY_STYLE.md` instead.
4. Only add a term if you can state what it implies *and* when it would sound forced.
   A term you cannot describe the misuse of is not understood well enough to add.
