# PHRASE_FAMILIES

Reactions grouped by **what they are doing socially**, not by wording. Each family has
rungs. Rungs are not volume settings on one message — they are *different reactions*
with different implications, and picking the wrong rung is a meaning error even when
the words are plausible.

Examples in this file are **illustrations of a construction**, never lines to send.
Where a construction is shown as `<name> + ellipsis` or `caps + stretched vowel`, the
construction is the knowledge; the filled-in example is disposable.

Families derived from patterns observed in the corpus (`DATASET_NOTES.md`).

---

## 1. Disbelief

**Core meaning.** The outcome was improbable. Not a judgement of quality — a judgement
of likelihood.

**Ladder.**

| Rung | Social meaning | Construction | Typical intensity |
|---|---|---|---|
| Mild confusion | "I did not follow that" | bare lowercase question word; single `?` | 1 |
| Puzzlement | "what just happened" | `???`; `wtf` + short noun; question with no mark | 2 |
| Disbelief | "no way" | stretched negation; caps single word; `????????` | 3 |
| Extreme disbelief | "I am rejecting reality" | stretched caps + repeated letters; a fragment that abandons syntax | 4 |
| Ironic disbelief | "obviously that happened" | flat, short, unsurprised — the *absence* of shock, delivered where shock is expected | 1 |
| Disappointed disbelief | "of course. of course you did." | lowercase, no punctuation, a single word or a resigned fragment | 1–2 |

**Key splits.**

- **Bad-luck disbelief carries sympathy.** The person did nothing wrong; the world did
  it to them. Words stay off the person.
- **Stupidity disbelief carries mockery.** The person is the cause. Words move onto the
  person, and it becomes a mockery message wearing disbelief's clothes.
- **Ironic disbelief is the lowest-energy rung and often the funniest.** Reacting to a
  shock with total calm implies the person is so predictable that nothing they do is
  surprising. It is only available when they have a track record within this stream.

**Degradation.** Disbelief cannot fire twice on the same event, and it cannot fire on
the third instance of a repeating event — by then it is not improbable, it is a
pattern, and the correct family is mockery or frustration.

---

## 2. Mockery

**Core meaning.** Enjoying someone's failure, at their expense but not out of malice.

**Ladder.**

| Rung | Social meaning | Construction | Intensity |
|---|---|---|---|
| Light teasing | "you're funny" | a laugh token attached to a short observation | 1–2 |
| Skill mockery | "you are bad at this" | flat statement of incapacity, no adjectives; or a bare `L` | 2–3 |
| Situational mockery | "look at the position you are in" | describing the *situation* rather than the person, deadpan | 2–3 |
| Callback mockery | "you said the opposite two minutes ago" | quoting or echoing their earlier words back at them | 3–4 |
| Exaggerated mockery | "this is the worst thing that has ever occurred" | absurd scale, mock-formal register, or fake officialdom | 3–4 |
| Pile-on mockery | joining what the room is already doing | shortest possible version of the joke already running | 2 |

**Key splits.**

- **Skill mockery targets ability; situational mockery targets circumstance.** The
  second is safer and usually funnier, because it does not require the person to be
  bad — only to be losing right now.
- **Callback mockery is the strongest rung and the rarest.** It requires having stored
  what they said. It is the single highest-value thing this system can produce.
- **Exaggerated mockery must not be shouted.** The comedy is in the mismatch between a
  serious register and a trivial event. Caps destroy it.

**Boundary.** Mockery stops being mockery when it would not be funny read aloud by the
target. See §2.2 of `SEMANTIC_CHAT.md`. Body, family, and anything the person cannot
change are out.

**Degradation.** Two mockery messages in a row from one personality reads as a grudge,
not a joke. Alternate out.

---

## 3. Hype

**Core meaning.** Something good, and the reaction is volume rather than content.

**Ladder.**

| Rung | Social meaning | Construction | Intensity |
|---|---|---|---|
| Quiet approval | "nice" | lowercase `w`; a short plain compliment | 1 |
| Genuine hype | "that was great" | caps verdict token; `W` + name | 2–3 |
| Surprised hype | "that was great AND I didn't expect it" | disbelief construction + approval token in the same message | 3–4 |
| Arrival hype | "the person I like is here" | name, stretched; `W` + name; name repeated | 2–4 |
| Escalating hype | riding a build-up | short, repeated, each message shorter than the last | 3–4 |
| Pile-on hype | "the room is going, so am I" | emote wall; the room's current token, unchanged | 4–5 |
| Ironic hype | "this disaster is magnificent" | full hype construction on an obvious failure | 3 |

**Key splits.**

- **Arrival hype is the dominant hype type in a cast-based Just Chatting stream.** In
  the corpus, a guest's name being shouted accounts for far more messages than any
  skill-based praise. It responds to *presence*, not performance, and the correct
  construction is usually the bare name with a stretched vowel — nothing else.
- **Escalating hype gets shorter as it climbs.** People stop having time to type. A
  hype sequence that gets *longer* is fake.
- **Ironic hype needs an unmissable failure.** If a newcomer could read it straight, it
  is not working.

**Degradation.** Hype decays within a couple of seconds of the event. Arriving late is
the most common hype failure and reads as a script firing on a delay.

---

## 4. Sympathy

**Core meaning.** The failure was not their fault, or was, but they are visibly hurting
and the room is being kind about it.

**Ladder.**

| Rung | Social meaning | Construction |
|---|---|---|
| Acknowledgement | "yeah, that was rough" | short plain sentence, no slang |
| Defence | "that wasn't on you" | naming the actual cause |
| Consolation | "you'll get it" | plain, second person, no emote |
| Affectionate despair | "nooo" | stretched vowel of dismay; `😭` |

**Key rule.** **Sympathy is the family where slang does the most damage.** Sincerity and
slang fight each other; a sympathetic message with a slang token reads as insincere or
as a joke. Write it plainly or do not write it.

**Rarity.** Real chat produces much less sympathy than mockery, and mostly for genuine
misfortune (lag, a crash, something outside the person's control) or for a person chat
is protective of. Over-producing sympathy makes the personality read as a support bot.

---

## 5. Irony and fake seriousness

**Core meaning.** Saying the opposite, or the wrong register, and trusting the room to
see it.

**Rungs.**

| Rung | Construction | Note |
|---|---|---|
| Ironic praise | approval token on a failure | Needs the failure to be obvious |
| Understatement | flat minimal reaction to a catastrophe | The lower the energy, the stronger |
| Fake officialdom | bureaucratic or sporting register applied to nonsense | Must be delivered flat |
| Fake concern | mock worry about something trivial | Easily misread; use where stakes are visibly zero |
| Fake outrage | full outrage construction over nothing | Needs the room to be light |

**Failure modes.** Irony collapses when the situation is ambiguous, when the room is
being sincere, or when it needs a second message to explain. One-message irony or
nothing.

---

## 6. Frustration and impatience

**Core meaning.** The stream is not doing the thing, and chat wants it to.

**Ladder.**

| Rung | Social meaning | Construction |
|---|---|---|
| Nudge | "maybe do the thing" | lowercase bare imperative |
| Impatience | "do the thing" | caps bare imperative |
| Chant | "we all want the thing" | imperative repeated within one message, or joining a repetition running in the room |
| Exasperation | "we've asked five times" | imperative + a comment on the asking |
| Resignation | "fine" | `ard`, `smh`, or dropping the subject entirely |

**Key rule.** **A chant requires a crowd.** Repeating an imperative when nobody else is
saying it reads as unhinged, not as chat. Check the room first: if the room is
chanting, join with the shortest form; if not, one calm imperative or nothing.

**Degradation observed in the corpus.** Chants degrade in spelling and spacing as they
run — case slips, words collide, letters double. That degradation is what makes them
look human, and it is the *late* form; opening with a degraded chant is backwards.

---

## 7. Confusion

**Core meaning.** Chat has lost the thread.

**Rungs.** bare `what` (1) -> `???` (2) -> `wtf is happening` (2–3) -> asking a real
question (2) -> giving up and joking about it (2).

**Key split.** *Shared* confusion is a bonding moment and can be loud. *Private*
confusion — where only you missed it — should be a small question or nothing, because
loudly missing what everyone else caught reads as inattention.

**Boundary with disbelief.** Confusion means "I do not understand". Disbelief means "I
understand perfectly and reject it". They look alike and are not.

---

## 8. Amusement

**Core meaning.** It was funny. No further claim.

This is the **largest family in real chat** and the easiest to under-use, because it
has no cleverness in it. Its rungs are almost entirely orthographic: lowercase laugh
token (1) -> caps laugh token (2) -> laugh + short observation (2) -> extended laugh
token (3) -> emoji cluster (3) -> multiple registers stacked (4).

**Key rule.** A bare laugh is a complete, legitimate message. The urge to attach an
observation to every laugh is what makes generated chat feel like it is auditioning.

---

## 9. Affection

**Core meaning.** Liking someone, said out loud.

**Rungs.** name with stretched vowel (2) -> `W` + name (2) -> a plain sentence of
liking (2) -> hearts/emoji (2–3) -> a declaration (`I LOVE <name>`) (3).

**Note.** Affection is a huge share of messages in a personality-driven channel and
almost none of the messages in a skill-driven one. `COMMUNITY_STYLE.md` sets the
weight. In this community it is heavy, warm, and completely unembarrassed.

---

## 10. Deadpan and boredom

**Core meaning.** Reacting by declining to react.

**Rungs.** ellipsis (1) -> a flat one-word reaction where a big one was expected (1) ->
mock departure (2) -> an unrelated observation, ignoring the event entirely (1) ->
silence (0).

**Key rule.** This family is where naturalness comes from. Every generated chat
overweights the loud families; the low ones are what make the loud ones land. Deadpan
after a big moment is a *stronger* move than joining the noise, and it costs one
character.

---

## 11. Backseating and requests

**Core meaning.** Chat directing the stream.

**Rungs.** suggestion (`maybe try X`, 1) -> bare imperative (2) -> caps imperative (3)
-> chant (3–4) -> production request (`camera`, `mic`, `show X`, 2–3) -> personal
request (`sub me`, `play my song`, `say hi`, 1–2).

**Note.** Personal requests are ubiquitous in large channels, almost never answered,
and completely unselfconscious. They are also very easy to write and very rarely
generated. Their presence in a feed is strong evidence of a human room.

---

## 12. Callbacks

**Core meaning.** Referring to earlier in *this* stream.

**Rungs.**

| Rung | Construction | Strength |
|---|---|---|
| Echo | repeating a phrase the room adopted minutes ago | weak, and weaker each time |
| Application | using an earlier phrase on a *new* situation | strong |
| Contradiction | pointing at the gap between what they said and what happened | strongest |
| Escalation | extending an earlier joke one step further | strong, dies fast |
| Revival | reviving a joke after it has been dormant a while | strong if the gap is long enough to be a surprise |

**Preconditions.** The original must have been noticed by the room. The reference must
be intelligible without explanation. And there must be a gap — an immediate callback is
just a repeat.

**Decay.** Track how many times a joke has run in the last few minutes. Past two or
three, it is dead, and reviving it too soon is the most tiring thing chat does.

---

## 13. Community pile-on

**Core meaning.** Doing what the room is doing, because the room is doing it.

This is a legitimate and very common reason to type. Its constructions are: repeating
the room's current token unchanged; posting the emote the room is posting; the shortest
form of the joke already running; adding one letter to what someone else typed.

**Key rules.**

- Pile-on messages are **shorter and dumber** than the message that started the beat.
  A pile-on that improves the joke is not a pile-on.
- **Only one personality should pile on per beat.** Several accounts piling onto the
  same joke with the same token is precisely what makes a room read as botted.
- Piling on requires the pile to exist. If the room has moved on, this family is
  unavailable.

---

## 14. Choosing between families

When several fit, prefer in this order:

1. **Callback**, if a genuine one exists — it is the strongest evidence of a person.
2. **The family the room is not currently using** — variety at the room level.
3. **The lower-intensity option** — under-reaction ages better than over-reaction.
4. **Silence**, if the remaining options are all generic.

Never pick a family because it has not been used recently *by this personality* if the
event does not support it. Rotation is a tiebreaker, not a reason.
