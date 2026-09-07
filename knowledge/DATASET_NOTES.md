# DATASET_NOTES

Evidence behind the rest of the knowledge base: what was scraped, what was measured,
what was thrown away, and how to redo it when more chat arrives.

Every percentage quoted in `SLANG_KNOWLEDGE.md`, `VARIATION.md` and
`COMMUNITY_STYLE.md` comes from here.

---

## 1. Sources

| Id | Source | Channel | Content | Messages |
|---|---|---|---|---|
| `kai-24h` | `corpus/test-chat-kaicenat.txt` — VOD chat replay, scraped from the Twitch web player | KaiCenat | "OFFICIAL 24 HOUR STREAM / MAFIA ANNUAL EVENT", Just Chatting, ~8.7M views. Windows around 10:51, 11:37, 12:26 and later into the VOD. | 609 |
| `jason-survival` | `corpus/twitch-chat-jasontheween.xlsx` — ExportComments.com export of VOD `2859079447` | jasontheween | "7 day survival", Just Chatting. Channel id 641972806. | 100 |
| | | | **Total analysed** | **709** |

Both are large personality-driven Just Chatting streams in the same social orbit, which
is why they are pooled. **Do not pool a gaming-focused or a small-channel scrape with
these** — the length, subject and slang distributions will differ materially and
averaging them would erase both. Add a new source id and a new column instead.

The scraped `.txt` is a raw page dump: it contains Twitch's own UI chrome (sidebar,
channel lists, promo copy) repeated between chat windows. Extraction keys on the
`HH:MM:SS` timestamp lines and takes the next non-empty line, which is the
`<badges><username>:<message>` row. Badge text is glued to the username with no
separator, so author names are only approximately recoverable; **message text is
recovered exactly**, which is what the analysis needs.

---

## 2. Measured statistics

All figures over the pooled 709 messages unless stated.

### Length

| Metric | Value |
|---|---|
| Median words | **1** |
| Mean words | 2.56 |
| One-word messages | **53.6%** |
| ≤3 words | **77.0%** |
| ≥8 words | 5.4% |
| Median characters | 9 |
| Mean characters | 15.0 |
| Longest message | 239 chars (an emote wall) |

### Case

| Register | Share of messages containing letters |
|---|---|
| ALL CAPS | **38.4%** |
| all lowercase | **36.3%** |
| Mixed | 25.2% |

### Punctuation

| Feature | Share |
|---|---|
| Ends with a full stop | **0.7%** |
| Contains any of `. , ! ?` | **5.4%** |
| Contains `?` | 2.1% |
| Contains `??` or more | 1.6% |
| Contains `!` | 1.7% |

### Orthographic variation

| Feature | Share |
|---|---|
| Contains a letter repeated 3+ times (stretching) | **26.4%** |
| Contains any emoji | 12.3% |
| Emote-only message (nothing but emote codes) | 5.9% |

### Content mix

| Category | Share |
|---|---|
| Mentions a cast member's name | **23.6%** |
| `W` family (`w`, `WW`, `WWWW…`, `dub`) | **12.7%** |
| Laugh emoji (`😂🤣😭😹`) | 10.3% |
| Laugh token (`lol`, `lmao`, `haha`, `LUL`…) | 7.9% |
| Imperative / backseat / production request | 7.3% |
| Question-shaped | 4.5% |
| `@`-directed at another viewer | 2.1% |
| `L` (alone) | ~1.7% (12 messages) |

### Emoji distribution

`😂` 170 · `🤣` 106 · `😭` 70 · `😍` 30 · `😹` 9 · `🍟` 5 · `💗` 5 · `😁` 5 ·
`🥰` 4 · `❤` 4 · everything else ≤3.

**`💀`: 1 occurrence**, inside a cluster, never alone.

### Emote codes

| Code | Count |
|---|---|
| `kaicQM` | 111 |
| `kaicFireMGM` | 34 |
| `kaicPrime` | 24 |
| `shiest50Ahh` | 17 |
| `LUL` | 11 |
| `plaqueboy4K` | 10 |
| `yrgeHAHA` | 10 |
| `mrflor4Swag` | 8 |
| `cobymjWtf` | 6 |
| `kaicDubs` | 6 |
| `fanumHEARTS` | 6 |
| `plaqueboyLogo` | 5 |
| `kaicENAT` | 5 |
| `madi2hLoyals` | 4 |
| `cinnaClap` 2 · `emiruTea` 2 · `databaseLOL` 1 · `kaicSoft` 1 · `Kappa` 1 | |

Channel emotes outnumber global emotes by roughly **10:1**.

### Room speed

In the `kai-24h` windows: **~7.4 messages per second** (609 messages across 82 distinct
seconds), peaking at 15 in one second. This is the number that caps message length —
see `VARIATION.md` §1.

### Slang presence checks

Present: `fax` 5 · `nah` family 4 · `gang` 4 · `bro` 9 · `bruh` 2 · `pre` 5 ·
`ts` 2 · `SYBAU` 2 · `crash out` 1 · `pressed` 1 · `finna` 1 · `asf` 1 · `smh` 1 ·
`wsg` 2 · `ard` 1.

**Absent (0 occurrences):** `fr` · `frfr` · `deadass` · `no cap` · `cap` · `goat` ·
`goated` · `cooked` · `cook` · `yap` · `yapping` · `twin` · `aint no way` ·
`chat is this real` · `rizz` · `aura` · `mid` · `based` · `ratio` · `KEKW` ·
`OMEGALUL` · `Sadge` · `monkaS` · `Copium` · `Pog` / `PogChamp` / `Poggers` · `ICANT`.

Absence across 709 messages of a very fast chat is meaningful, not incidental. It is
the basis for §5 of `COMMUNITY_STYLE.md`.

---

## 3. What was excluded, and why

Frequency alone was not treated as evidence of usefulness. Discarded:

- **System messages.** Sub/resub/gift notifications
  (`X subscribed at Tier 1. They've subscribed for N months!`) — 5 in the corpus. These
  are Twitch speaking, not viewers. Imitating them would be both wrong and, in a chat
  client, impossible.
- **Bot commands and cheer syntax.** `!watchtime`, `!roulette 4000`, `!gamble all`,
  `Cheer 10000000000000000`. Real and frequent, but emitting them spends currency or
  triggers third-party bots.
- **Page chrome.** Twitch's sidebar, channel listings, promo text and the "audio muted"
  notice, all interleaved in the raw scrape. Removed by the timestamp-keyed extractor.
- **Invisible-character padding.** Several messages carry zero-width characters
  (`LOL ͏`, `Number 1 Streamer Cant Do Shit 󠀀`) — a Twitch trick to bypass the
  duplicate-message filter. This is a *bot-evasion artefact*, not a linguistic feature,
  and reproducing it would be imitating spam.
- **Pure keyboard mash.** `Urhrjdjd`, `geweg`, `wwiwiwiwowoow`. Kept as evidence that
  mashing happens; not modelled as a style.
- **Slurs, sexual remarks about people, and personal cruelty.** Present in the source.
  Recorded as description of the room's edges in `COMMUNITY_STYLE.md` §7 and explicitly
  excluded from anything the system generates.
- **Individual identity markers.** Skin-tone modifiers, national flags, personal
  signatures. These belong to specific people and would be impersonation if reused.

Kept despite looking like noise, because they *are* the linguistic signal:

- Chant degradation (`GO PLAYGO PLAY GO PLAYYY`, `Go play go plyyy`).
- Uncorrected typos (`sleap`, `Mornig`, `clam down`, `MOSTARD`).
- Name misspellings (`Blizo`/`Bilzo`, `Rema`/`Reem`, `MADUII`).
- Emote walls — they are how this room participates.

---

## 4. Reproducing the analysis

Extraction from the raw `.txt` scrape:

```python
import re

lines = open("corpus/test-chat-kaicenat.txt", encoding="utf-8", errors="replace").read().split("\n")
stamp = re.compile(r"^\d\d:\d\d:\d\d$")
rows, i = [], 0
while i < len(lines):
    if stamp.match(lines[i].strip()):
        j = i + 1
        while j < len(lines) and not lines[j].strip():
            j += 1
        if j < len(lines):
            author, _, text = lines[j].rstrip().partition(":")   # badges are glued to the name
            rows.append((lines[i].strip(), author, text))
        i = j + 1
    else:
        i += 1
```

Extraction from an ExportComments `.xlsx` (no third-party library needed — it is a zip
of XML; shared strings in `xl/sharedStrings.xml`, cells in `xl/worksheets/sheet1.xml`,
comment text in column `H`, author in `C`, badges in `D`).

Normalisation used for token counts: lowercase, collapse any letter repeated 3+ times to
a single letter, strip leading/trailing non-alphanumerics. This merges `WWWW`/`w`,
`LMAOOOO`/`lmao` and `MADIIIII`/`madi` into one bucket, which is what makes the family
counts meaningful.

---

## 5. Adding a new scrape

0. The measurements in §2 are reproduced by `apps/desktop/scripts/analyse-corpus.cjs`
   (run with no arguments), which also writes them as a dated snapshot into
   `profiles/just-chatting-large.json` with `--write`. Recorded app sessions
   (`corpus/sessions/*.jsonl`) are measured with `--session <file> --profile <id>
   --write`. Snapshots are appended, never overwritten.
1. Put the raw export in `corpus/` with a descriptive filename including the channel.
2. Add a row to §1 with its message count and a one-line description of the stream.
3. Re-run §2 for the new source and **add a column** rather than overwriting — drift
   between streams and between dates is itself signal, and a single blended average
   hides it.
4. Re-run the presence/absence checks in §2. A term moving from absent to present is the
   trigger to write a `SLANG_KNOWLEDGE.md` entry for it; a term that stays absent across
   several scrapes should be added to the exclusion list in `COMMUNITY_STYLE.md` §5.
5. New vocabulary gets a full entry — meaning, tone, fits-when, forced-when, intensity,
   near-neighbours. **If the "forced when" cannot be written, the term is not understood
   well enough to add.**
6. If the new source is a different kind of channel (gaming, small, non-English), start a
   new `COMMUNITY_STYLE` file rather than diluting this one. The universal layers should
   need no changes at all.

---

## 6. Known gaps

Honest limits of the current corpus, so nothing is over-claimed:

- **Two channels, one social scene.** Everything here describes large,
  personality-driven, US, Just-Chatting-style rooms. It says nothing reliable about
  gaming chats, small channels, or non-English communities.
- **Small absolute size.** 709 messages is enough for orthographic distributions (which
  converge fast) but thin for the long tail of vocabulary. Terms with counts of 1–2 are
  observations, not established patterns.
- **Sampled windows, not continuous.** The `kai-24h` scrape covers a handful of minutes
  spread across a 24-hour VOD, so it over-represents high-activity moments and
  under-represents dead air. **Real streams are quieter than this corpus suggests** —
  which means the silence guidance in `SEMANTIC_CHAT.md` §1.8 is, if anything,
  understated.
- **No streamer audio.** The scrape has chat only. Event/reaction pairing in
  `CHAT_EXAMPLES.md` is inferred from chat's own content, not from what was said on
  stream. A future scrape aligned with a transcript would substantially improve the
  callback and confidence/failure modelling.
- **VOD chat replay, not live chat.** Timing is preserved, but deleted and timed-out
  messages are missing, so the corpus is slightly cleaner than the live room was.
