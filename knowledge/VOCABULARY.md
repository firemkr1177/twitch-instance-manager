# VOCABULARY

The community's word list, as tiers. Machine-read at runtime by
`apps/desktop/src/main/knowledge.ts`, and hand-editable — the format is just the
bullet lists below.

This exists because generic Twitch slang leaks in by default. A model asked to "sound
like Twitch chat" reaches for the internet-wide stereotype of Twitch chat, which is a
different room from this one. Tiers make the difference enforceable instead of hopeful.

**Format.** One term per bullet under a tier heading. Anything after an em dash is a
note for humans and is ignored by the parser. Terms are matched case-insensitively on
word boundaries, except emote codes, which are matched exactly because Twitch renders
them by exact case.

**Tiers**

| Tier | Effect |
|---|---|
| `Preferred` | Named to the model as this room's natural vocabulary. Still only used when the situation calls for it. |
| `Uncommon` | Allowed, but the model is told they are rare here. Reaching for one should feel like a choice. |
| `Excluded` | Never sent. Stripped from a candidate if removing it leaves a sensible message, otherwise the candidate is dropped. |

Excluding a term is a claim about this community, not about the term. Everything in the
excluded list below is real, widely-used Twitch language somewhere — just not here.

---

## Preferred

- W — approval, and the standard greeting for someone arriving
- WW
- L
- lol
- LOL
- LMAO
- LMAOO
- gg
- ggs
- nah
- NAHHH
- naaaah
- oh nah
- hell nah
- fax
- yo
- yooooo
- ayy
- wsg
- ard
- bye
- what
- wtf
- smh
- gang
- ts
- pre — staking channel points on a Twitch prediction
- crash out
- pressed
- fry
- frying
- demon
- nasty
- finna
- asf
- fair
- 😂
- 🤣
- 😭
- 😍
- ???
- ...

## Uncommon

- bro — about one message in eighty in the reference corpus; not a garnish
- bruh
- LUL
- Kappa
- boooo
- okkk
- disqualified
- NotLikeThis

## Excluded

- KEKW — this community does not use it
- KEKKEKW — malformed variant seen in testing
- OMEGALUL
- LULW
- Pog
- PogChamp
- Poggers
- PogU
- Sadge
- monkaS
- Copium
- ICANT
- NOTED
- WeirdChamp
- PauseChamp
- 4Head
- KKona
- 💀 — the token most associated with an AI imitating Twitch chat; this room uses 😭 and 🤣
- fr
- frfr
- deadass
- no cap
- goated
- goat
- cooked
- cooking
- yapping
- yap
- twin
- rizz
- aura
- mid
- based
- ratio
- chat is this real
- aint no way
- SYBAU — real here, but hostility-shaped and out of scope
- kaicQM — wrong channel: KaiCenat's emote, renders as raw text anywhere else
- kaicFireMGM — wrong channel
- kaicPrime — wrong channel
- kaicDubs — wrong channel
- kaicENAT — wrong channel
- kaicSoft — wrong channel
- shiest50Ahh — wrong channel
- plaqueboy4K — wrong channel
- plaqueboyLogo — wrong channel
- yrgeHAHA — wrong channel
- mrflor4Swag — wrong channel
- cobymjWtf — wrong channel
- fanumHEARTS — wrong channel
- madi2hLoyals — wrong channel
- cinnaClap — wrong channel
- emiruTea — wrong channel
- databaseLOL — wrong channel

---

## On channel emotes

A channel emote only renders on the channel that owns it. The codes above came from the
scraped KaiCenat and jasontheween VODs, so on any other channel they are literal text
and are the most conspicuous possible mistake.

**Never emit an emote code that has not been seen in the current channel's own chat.**
When this system runs on a channel with its own emotes, move them from `Excluded` to
`Preferred` and delete the ones belonging to other channels. Until then, emoji are the
only safe visual reaction.

## On the cast names

`COMMUNITY_STYLE.md` lists the cast of the reference streams — Madi, Reem, Bilzo and the
rest. Those are people in *those* streams. They are not in this one, and naming them
here would be the same error as a wrong emote code. Names are only usable when they have
been seen in the current channel's chat or on screen.
