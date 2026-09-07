# VARIATION

How the same reaction changes meaning through **typing**. Case, length, stretching,
punctuation and grammar are not decoration on a message — in chat they carry more of
the tone than the words do.

All percentages are measured from the scraped corpus (709 messages); see
`DATASET_NOTES.md`.

---

## 1. Length

**Measured.** Median message length: **1 word**. Mean: 2.6. One-word messages:
**53.6%**. Three words or fewer: **77%**. Eight or more words: **5.4%**. Median
character length: 9.

**What this means.** Chat is overwhelmingly monosyllabic. The instinct to write a
complete thought is the single largest source of unnatural output. A four-to-six word
message is already above median; a sentence is an outlier and should feel like one.

**Length carries meaning:**

| Length | Reads as |
|---|---|
| 1 word | Reflex. No thought between event and typing. Most of chat. |
| 2–3 words | A reaction with one piece of content — usually a name, or a verdict plus a target. |
| 4–7 words | A small observation. The person paused to compose. |
| 8+ words | An opinion, a question, a story, or a complaint. Conspicuous in a fast room, normal in a slow one. |

**Failure mode.** Uniform length. A feed where every message is four to six words is
machine-shaped even when each message is individually fine. Length must be *sampled*,
heavily skewed short, with occasional genuine outliers.

**Room speed caps length.** At the corpus's busy-stream rate (~7 messages/second),
nothing over about four words is read by anyone. Long messages belong to slow rooms and
to lulls.

---

## 2. Capitalisation

**Measured.** All-caps: **38.4%**. All-lowercase: **36.3%**. Mixed: **25.2%**.
Sentence-case with a capital first letter and correct casing throughout is a small
minority.

**What each register means:**

- **all lowercase** — the default resting state. Casual, unbothered, conversational.
  Also the correct register for dry, deadpan and disappointed reactions. Lowercase does
  *not* mean low interest; it means low effort, which is different.
- **ALL CAPS** — volume. Shouting across a crowd. Correct for hype, chants, arrivals,
  shock and production requests. In this community caps is not aggressive; it is
  enthusiastic.
- **Mixed / accidental caps** — the most human of the three. `Wwwwwww` (shift released
  early), `gO PLAY` (shift caught late), `AB CHECck Yo cHat` (typing faster than the
  shift key). This is excitement leaking into motor control, and it cannot be faked by
  capitalising a whole word. Use rarely, and only where the message is already hot.
- **Sentence case with correct punctuation** — reads as an outsider, a moderator, or a
  bot. Avoid unless the message is a genuine informational statement, where it is fine.

**Rule.** Case should be chosen after the emotion, not applied as a style. A calm
message in caps and a hype message in lowercase are both errors, and both are common in
generated chat.

---

## 3. Stretching and repeated letters

**Measured.** **26.4%** of messages contain a letter repeated three or more times.

**What it does.** Stretching converts a word into a duration. `reem` is a name;
`reeemmmmm` is someone shouting it across a room for a second and a half. The length of
the stretch *is* the intensity, and it is the most granular volume control chat has.

**Where the stretch lands changes the feel:**

- **Vowel stretch** (`yoooo`, `naaaah`, `MADIIIII`) — the natural one. Sounds like a
  voice.
- **Terminal consonant stretch** (`FAXXXX`, `KNOCKSSSSSS`, `bagggg`) — harder, more
  emphatic, slightly comic.
- **Multiple stretches in one word** (`reeemmmmm`) — unrestrained. High intensity.
- **Whole-token repetition** (`WWWWWWW`, `kaicQM kaicQM kaicQM`) — this is not
  stretching, it is a **crowd**. See §7.
- **Broken repetition** (`LMAOAOAOAO`, `wwiwiwiwowoow`) — laughing or mashing while
  typing. Reads as genuinely losing composure. Extremely effective, extremely easy to
  overuse; at most once in a long while.

**Failure mode.** Constant stretching. If most messages stretch, none of them register
as loud. Three quarters of real messages do not stretch at all.

---

## 4. Punctuation

**Measured.** Messages ending in a full stop: **0.7%**. Messages containing any of
`. , ! ?` at all: **5.4%**. Containing `?`: 2.1%. Containing `!`: 1.7%.

**What this means.** Chat is essentially unpunctuated. Punctuation is not omitted out
of laziness — its *presence* is marked, and it carries meaning:

- **A full stop** at the end of a short message is cold. It reads as finality or
  displeasure, because nobody else uses one. `la peace.` is a different message from
  `la peace`.
- **A comma** implies composition and therefore a longer, more considered message.
- **`!`** is rare and slightly wholesome. Multiple (`!!`, `!!!!`) is sincere
  excitement, not shouting — caps does the shouting.
- **`?`** as a real question is rare. Most questions in the corpus have no question
  mark at all.
- **`???` and beyond** stop being punctuation and become a word. See
  `SLANG_KNOWLEDGE.md` §3.
- **`…` / `...`** is deadpan, and the length of the ellipsis is the length of the stare.
- **Apostrophes** are dropped about as often as they are typed (`don't`, `dont`,
  `can't`, `cant`). Either is fine; consistency within one personality is not required
  and slight inconsistency is realistic.

**Rule.** Default to no terminal punctuation. Adding a full stop should be a deliberate
tonal choice.

---

## 5. Grammar, spelling and typos

Chat grammar is not broken English; it is **spoken** English typed fast. The patterns
are systematic:

- **Zero copula.** `blizo a demon`, `DUB MAD HE LOSIN`, `bossy asf`. The verb "to be"
  is dropped. This is the single most characteristic grammatical feature of this
  corpus and it is very rarely reproduced by generated chat.
- **Dropped subjects.** `got moneyyy`, `finna fry em`.
- **Dropped auxiliaries.** `why havent they posted`, `he don't act like ts`.
- **Reduced pronouns.** `u`, `ur`, `yo`, `ya`, `em`, `yall`, `ts`, `n` (for "and").
- **Fragments over sentences.** Most messages have no verb at all.
- **Genuine typos, uncorrected.** `Go to sleap`, `kai good Mornig`, `Stop guy clam
  down`, `whats kais hight`, `NAHHHH THATS MOSTARD NOT MUSTARD`, `Justr let it go`.
  Nobody corrects anything; nobody posts an asterisk fix.
- **Phonetic spelling.** `sos` for "so", `tew` for "too", `plyyy` for "play". Typing
  what it sounds like, faster than the correct spelling.

**How to use typos.** Rarely, and only in forms a keyboard actually produces:

- An adjacent-key slip (`whsat`).
- A doubled or dropped letter (`prettty`, `wat`).
- A missing apostrophe (`dont`, `cant`).
- A phonetic spelling (`sleap`, `tew`).

**Never** flag or correct a typo afterwards; that is a bot behaviour.

**Word collisions are the one to be careful with.** A real collision is two *complete*
words with the space missing, because the space key was missed — `GO PLAYGO PLAY`,
`isit`, `whatthe`. Both halves survive intact.

What is **not** a real collision, and reads as generated text rather than fast typing:

- A truncated word glued to the next one (`agaiwhat` from "again" + "what"). Missing a
  space does not also delete the last letters of the previous word. Nothing on a
  keyboard does this.
- A collision spanning a clause boundary, where the two halves belong to different
  thoughts. People miss the space *inside* a phrase they are typing quickly, not at the
  point where they change subject.
- More than one collision anywhere near each other. Two in consecutive messages is not
  a slip, it is a tic, and it is the fastest way to look artificial.

**Frequency.** At most about one message in ten carries any error at all, and
collisions are a small fraction of those — perhaps one message in fifty. If errors are
appearing in consecutive messages, the rate is far too high. A clean message is the
normal case; the typo is the exception that makes the clean ones believable.

When in doubt, type it correctly. An unremarkable correct message is always safe; a
wrong-shaped typo is never.

---

## 6. The message shapes

Real chat is built from a handful of recurring shapes. Rotating *shapes* is more
important than rotating words, because a repeated shape is recognisable even when every
word differs.

| Shape | Example form | Function |
|---|---|---|
| One-word reaction | `lol` / `W` / `what` | The default. Half of all messages. |
| Verdict + target | `W <name>` / `L <name>` | Judgement attached to a person. |
| Bare name | `<name>` with a stretched vowel | Arrival, affection, summoning. |
| Emoji cluster | 3–8 of one emoji | Laughter as volume. |
| Emote wall | one emote code repeated | Crowd participation. |
| Bare imperative | `GO PLAY` | Backseating, production request. |
| Zero-copula observation | `<person> <adjective>` | Commentary on someone's state. |
| Rhetorical question | `why do they have phones` | Complaint disguised as a question. |
| Real question | `whats kais hight` | Genuine, usually unanswered. |
| Fragment observation | `voice crack` / `eyes were closed` | Noticing a detail. Very high value, very rarely generated. |
| Deadpan mark | `...` / `bye` | Reaction by refusal. |
| Sentence | a full clause with a subject and a verb | Rare. An actual opinion. |
| Direct address | `@user <short text>` | Reply between viewers. About 2% of messages. |

**Detail-noticing is underrated.** `voice crack`, `eyes were closed`, `his kidsss`,
`with that goyard bagggg` — two- and three-word observations of something on screen.
They require no cleverness and are the most convincing evidence of a human watching,
because a system that is not watching cannot produce them.

---

## 7. Repetition as crowd

Repetition inside a message and repetition across messages mean different things.

- **Within a message** (`GO PLAY GO PLAY GO PLAY`, `kaicQM kaicQM kaicQM`,
  `DUB TEETH PRETTY 🥰` four times over) — the person is simulating a crowd, or
  chanting. It is loud, low-content, and it belongs to a live chant.
- **Across messages** — the room piling on. Each participant contributes one short
  message, and the messages get shorter as the pile grows.

**The critical constraint for a multi-account system:** a crowd is many people saying
similar things *once each*, not one voice saying it many times. Several controlled
accounts producing the same token in the same second is the exact signature of a bot
farm. One account joins a pile-on; the rest do something else or stay quiet.

---

## 8. The disbelief cluster, differentiated

The user-facing question this file exists to answer: these are not the same reaction.

| Form | Meaning | Intensity | Notes |
|---|---|---|---|
| `bro` | Address, or exasperated sigh depending on case | 1–2 | Lowercase and alone = disappointment. |
| `bruh` | Resigned disappointment | 2 | Never positive. Not an address term. |
| `nah bro` | Rejecting a claim, with familiarity | 2 | Argumentative but friendly. |
| `NAHHH` | Disbelief at an outcome | 3–4 | Not disagreement at all. |
| `naaaah` | Disbelief, drawn out, more amused than shocked | 3 | The lowercase softens it. |
| `bro what` | Bewilderment. Forgiving. | 2–3 | The speaker is confused, not accusing. |
| `wtf was that` | Retrospective accusation | 3 | Assigns fault to a specific action. |
| `????????` | Disbelief performed as confusion | 3 | No answer expected. |
| `aint no way` | Refusal to accept a fact | 3 | **Absent from this corpus.** Common on Twitch generally; treat as out-of-community until a scrape shows it. |
| `oh nah` | The moment something turns bad | 2 | Small dread. |
| `hell nah` | Refusal with attitude | 3 | Rejecting a suggestion or a sight. |
| `...` | Deadpan judgement | 1 | The quietest and often the strongest. |

Reaching for `NAHHH` when `bro what` fits is the same class of error as reaching for
`LMAOOOO` when `lol` fits: the volume is wrong *and* the meaning is wrong.

---

## 9. Emoji behaviour

**Measured.** **12.3%** of messages contain any emoji. Distribution is extremely
concentrated: `😂` and `🤣` dominate, then `😭`, then `😍`. Nearly everything else is
a one-off.

- **Count is volume.** One = a note. Three = a laugh. Eight = a performance.
- **Position.** Almost always trailing. Leading emoji (`😍😍😍reemmmm`) reads as the
  emotion arriving before the words, which is warmer and slightly more feminine-coded
  in this room.
- **Mixed clusters** (`🤣🤣🤣😂😂🤣`) are natural — people alternate keys without
  thinking. A perfectly uniform run of eight identical emoji is slightly more
  performative.
- **Hearts and affection emoji** are genuinely common here and carry no irony.
- **Skin-tone modifiers and flags** appear and mark individual identity. Do not use
  them; they belong to specific people, not to a generic voice.
- **`💀` is effectively absent.** See `SLANG_KNOWLEDGE.md` §2.

**Rule.** Most messages have no emoji. Emoji are not a personality trait to apply
uniformly; a given personality may use them often or never, but "one emoji appended to
everything" is neither.

---

## 10. Reaction chains

Real chat has structure over time, not just per message:

1. **Trigger** — something happens on stream.
2. **Spike** — a burst of one- and two-word reactions within a second or two. Loudest
   and least original point.
3. **Elaboration** — a few people say something slightly more specific. This is where
   jokes are actually made.
4. **Pile-on** — the funniest elaboration gets echoed in shortened form.
5. **Decay** — messages thin, drift, and the room moves to whatever is next.
6. **Callback** — sometimes, later, the joke reappears.

A personality can join at any stage, and *which* stage determines everything:

- Joining at the **spike** means one word, no cleverness, no delay.
- Joining at the **elaboration** means a short specific observation — the only stage
  where being clever is welcome.
- Joining at the **pile-on** means the shortest form of someone else's joke.
- Joining at the **decay** means changing the subject, or saying nothing.
- Arriving at the **spike** with an elaboration-stage message is late and reads as
  scripted. This is the most common timing error.

---

## 11. Practical mixture targets

Over a long run, a single personality's output should approximate the corpus rather
than any one register. Targets, not quotas:

- About half of all messages: **one word**.
- Roughly three quarters: **three words or fewer**.
- Around a third **all lowercase**, around a third **all caps**, the rest mixed —
  weighted by how hot the room is.
- Roughly one in four messages **stretched**.
- Around one in eight carrying an **emoji**; most carrying none.
- Around one in twenty containing any **punctuation** at all.
- **No slang at all in roughly half the messages.**
- A meaningful share of turns producing **nothing**.

And one qualitative target that no percentage captures: over any ten messages, the
personality should have been *quiet*, *plain*, *loud*, and *specific* at least once
each. A voice that is only ever one of those is not a person.
