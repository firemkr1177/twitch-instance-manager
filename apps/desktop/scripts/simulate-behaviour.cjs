/**
 * Behavioural and statistical evaluation suite for auto mode.
 *
 * Three parts:
 *
 *   A. STATISTICAL — the local plan's sampled distributions per condition, and
 *      the realised distribution of SENT messages over a long simulated
 *      session with a plan-following fake model, compared to the reference
 *      corpus profile.
 *   B. CONVERSATIONAL — scenario tests that assert *properties* of what the
 *      pipeline does (what the prompt carries, what gets dropped and why,
 *      which reaction phase the room is in), never exact messages.
 *   C. UNIT — fingerprint, staleness, intent derivation, identity, emote and
 *      length gates, metrics warnings.
 *
 * The fake model here is deliberately compliant: it renders whatever the plan
 * asked for. That is the point — the suite measures the pipeline, not Claude.
 *
 *   node apps/desktop/scripts/simulate-behaviour.cjs
 */

const Module = require("module");
const path = require("node:path");

// --- virtual clock ---------------------------------------------------------------

let vnow = 1_700_000_000_000;
let nextTimerId = 1;
let timers = [];
const realSetTimeout = global.setTimeout;
global.setTimeout = (fn, ms = 0, ...args) => {
  const timer = { id: nextTimerId++, at: vnow + ms, fn, args };
  timers.push(timer);
  return timer.id;
};
global.clearTimeout = (id) => {
  timers = timers.filter((timer) => timer.id !== id);
};
global.setInterval = () => ({ unref() {} });
global.clearInterval = () => {};
Date.now = () => vnow;

let rngSeed = 424242;
const seededRandom = () => {
  rngSeed = (rngSeed * 1103515245 + 12345) % 2147483648;
  return rngSeed / 2147483648;
};
Math.random = seededRandom;

const drain = async () => {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
};
const vsleep = (ms) => new Promise((resolve) => global.setTimeout(resolve, ms));
async function runUntil(endAt) {
  let guard = 0;
  while (vnow < endAt && guard++ < 1_000_000) {
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift();
    if (!next) break;
    if (next.at > endAt) {
      vnow = endAt;
      break;
    }
    vnow = Math.max(vnow, next.at);
    try {
      next.fn(...next.args);
    } catch (err) {
      console.error("timer threw:", err);
    }
    await drain();
  }
}
const advance = (ms) => {
  vnow += ms;
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") {
    return {
      app: { getPath: () => path.join(__dirname, "__no_such_userdata__") },
      clipboard: { readText: () => "", writeText: () => {} },
      safeStorage: { isEncryptionAvailable: () => false },
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const dist = path.join(__dirname, "..", "dist", "main");
const { BotManager, parseMessage } = require(path.join(dist, "bot.js"));
const { Room, fingerprint, cosine, FINGERPRINT_THRESHOLD, conceptsOf } = require(path.join(dist, "room.js"));
const { StreamState } = require(path.join(dist, "stream.js"));
const { personaFor, newSessionMood, effectiveTrait, newMemory, describeHabits } = require(path.join(dist, "personas.js"));
const { buildPlan, deriveIntent, overLength, scoreOpportunity, OPPORTUNITY_THRESHOLD } = require(path.join(dist, "plan.js"));
const { ProfileLibrary } = require(path.join(dist, "profiles.js"));
const { Metrics, styleOf } = require(path.join(dist, "metrics.js"));
const { KnowledgeBase } = require(path.join(dist, "knowledge.js"));

// --- assertions -----------------------------------------------------------------

let passed = 0;
const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const scenario = (name) => console.log("\n" + name);
const pct = (k, n) => (n === 0 ? 0 : Number(((k / n) * 100).toFixed(1)));

// --- plan-following fake model ---------------------------------------------------

const CONTENT = [
  "creeper", "diamonds", "house", "roof", "village", "lava", "cave", "torch", "iron", "chest", "zombie", "bed",
  "again", "already", "finally", "bro", "chat", "he", "that", "was", "so", "close", "this", "is", "the", "wild",
  "insane", "nice", "rough", "fair", "true", "same", "yeah", "ok", "nah", "what", "why", "how", "lol", "lmao",
];
const ONE_WORD = ["lol", "W", "L", "nah", "what", "true", "same", "ok", "fair", "wow", "nice", "rip", "yeah", "hmm", "bruh", "omg", "no", "yes", "sheesh", "again"];
const EMOJI_POOL = ["😂", "🤣", "😭"];

/** Reads the plan back out of the prompt and renders a message that obeys it. */
function planFollowingModel(prompt) {
  if (seededRandom() < 0.1) return "(nothing)";
  const emoteOnly = /Send only the emote (\S+)/.exec(prompt);
  if (emoteOnly) return emoteOnly[1];
  const echo = /Echo of: "([^"]+)"/.exec(prompt);
  if (echo) return echo[1];
  let words = 1;
  const one = /Length: one word/.test(prompt);
  const about = /Length: (?:about|roughly|up to about) (\d+) words/.exec(prompt);
  if (!one && about) words = Number(about[1]);
  const question = /A question is acceptable/.test(prompt);
  const casing = /Typing: all caps/.test(prompt) ? "caps" : /Typing: all lowercase/.test(prompt) ? "lower" : /caps with a slip/.test(prompt) ? "mixed" : "natural";
  const stretch = /one stretched vowel is fine/.test(prompt) && seededRandom() < 0.8;
  const emoji = /one emoji at the end is fine/.test(prompt) ? (seededRandom() < 0.7 ? 1 : 0) : /small cluster of the same emoji/.test(prompt) ? 3 : 0;
  const punctuation = /punctuation only if it means something/.test(prompt) && seededRandom() < 0.5;

  const parts = [];
  if (words === 1) {
    parts.push(ONE_WORD[Math.floor(seededRandom() * ONE_WORD.length)]);
  } else {
    if (question) parts.push(["why", "how", "wait", "is", "did"][Math.floor(seededRandom() * 5)]);
    while (parts.length < words) parts.push(CONTENT[Math.floor(seededRandom() * CONTENT.length)]);
  }
  let text = parts.join(" ");
  if (stretch) text = text.replace(/([aeiou])(?=[^aeiou]*$)/i, (m) => m + m + m);
  if (casing === "caps") text = text.toUpperCase();
  else if (casing === "lower") text = text.toLowerCase();
  else if (casing === "mixed") text = text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
  else if (seededRandom() < 0.5) text = text.toLowerCase();
  if (question && punctuation) text += "?";
  else if (punctuation && seededRandom() < 0.3) text += "!";
  if (emoji > 0) text += " " + EMOJI_POOL[Math.floor(seededRandom() * EMOJI_POOL.length)].repeat(emoji);
  return text;
}

// --- harness ---------------------------------------------------------------------

const CHANNEL = "firemkr";

function makeHarness(model, options = {}) {
  const state = { chat: [], prompts: [], injected: [] };
  const views = {
    // The app reads the last thirty DOM lines; the fixture does the same.
    readChat: async () => state.chat.slice(-30).map((line) => ({ ...line })),
    sendGate: async () => ({ ready: true }),
    injectMessage: async (slot, text) => {
      if (options.sendLatencyMs) await vsleep(options.sendLatencyMs);
      state.injected.push({ slot, text, at: vnow });
      state.chat.push({ author: `bot${slot}`, text, at: vnow });
      return { sent: true };
    },
    readStreamMeta: options.meta ? async () => options.meta() : undefined,
  };
  const store = {
    channel: CHANNEL,
    slots: options.slots ?? [1, 2, 3, 4, 5],
    minChatters: 0,
    minInterval: options.minInterval ?? 1,
    maxInterval: options.maxInterval ?? 1,
    autoModeEnabled: true,
    perAccountIntervals: false,
    recordSessions: false,
    transcriptFile: null,
  };
  const claude = {
    isRateLimited: () => false,
    generateComment: async (prompt) => {
      state.prompts.push(prompt);
      if (options.latencyMs) await vsleep(options.latencyMs);
      return typeof model === "function" ? model(prompt, state) : model;
    },
  };
  const bot = new BotManager(views, store, claude, () => {});
  bot.setAccounts(store.slots.map((slot) => ({ slot, login: options.logins?.[slot] ?? `bot${slot}` })));
  bot["isRunning"] = true;
  bot["room"].setBroadcaster(CHANNEL);
  return {
    state,
    bot,
    say(author, text, extra = {}) {
      state.chat.push({ author, text, at: vnow, ...extra });
    },
    async turn() {
      bot["nextEligibleAt"] = 0;
      await bot["tick"]();
    },
    decisions: () => bot.getStatus().decisions,
    lastPrompt: () => state.prompts[state.prompts.length - 1] ?? "",
  };
}

/** A fixture room in a given condition, for direct plan sampling. */
function fixtureRoom(condition) {
  const room = new Room(CHANNEL);
  const stream = new StreamState(CHANNEL);
  const own = new Set(["bot1"]);
  const base = vnow - 60_000;
  if (condition === "quiet") {
    room.ingest([{ author: CHANNEL, text: "ok mining", at: base }], own);
    advance(5_000);
    room.ingest([{ author: "v1", text: "y level 11", at: vnow - 40_000 }], own);
  } else if (condition === "steady") {
    room.ingest([{ author: CHANNEL, text: "ok mining", at: base }], own);
    for (let i = 0; i < 8; i += 1) {
      advance(3_000);
      room.ingest([{ author: `v${i % 3}`, text: ["y level 11", "torches", "nice", "watch out", "lol", "dig down", "he found iron", "ok"][i], at: vnow }], own);
    }
  } else if (condition === "spike") {
    room.ingest([{ author: CHANNEL, text: "ok mining", at: base }], own);
    advance(3_000);
    room.ingest([{ author: "v1", text: "watch out", at: vnow }], own);
    advance(1_000);
    room.ingest(
      [
        { author: "v2", text: "NOOOO", at: vnow },
        { author: "v3", text: "rip", at: vnow },
        { author: "v4", text: "LMAOOO", at: vnow },
        { author: "v5", text: "creeper", at: vnow },
      ],
      own,
    );
  }
  return { room, stream };
}

// --- run --------------------------------------------------------------------------

(async () => {
  const profiles = new ProfileLibrary();
  const reference = profiles.reference();
  console.log(`reference profile: ${reference.id} (${reference.calibrated ? "calibrated" : "UNCALIBRATED"}, ${reference.measuredFrom})`);

  // ==================================================================================
  scenario("A1. Plan distribution per condition (3000 plans each)");
  {
    const summarise = (condition) => {
      const { room, stream } = fixtureRoom(condition);
      const memory = newMemory();
      const counts = { n: 0, one: 0, le3: 0, ge8: 0, caps: 0, lower: 0, natural: 0, question: 0, emoji: 0, stretch: 0, words: 0, reflex: 0, plain: 0, observation: 0, echo: 0 };
      for (let i = 0; i < 3000; i += 1) {
        const persona = personaFor(`viewer${i % 12}`, (i % 12) + 1);
        const plan = buildPlan({
          persona,
          mood: null,
          memory,
          speaker: persona.identity,
          room,
          stream,
          profile: profiles.select(null, room.energy()),
          relation: "close",
          realisedEmojiRate: null,
          random: seededRandom,
        });
        counts.n += 1;
        counts.words += plan.targetWords;
        if (plan.targetWords === 1) counts.one += 1;
        if (plan.targetWords <= 3) counts.le3 += 1;
        if (plan.targetWords >= 8) counts.ge8 += 1;
        if (plan.casing === "caps" || plan.casing === "mixed") counts.caps += 1;
        if (plan.casing === "lower") counts.lower += 1;
        if (plan.casing === "natural") counts.natural += 1;
        if (plan.questionAllowed) counts.question += 1;
        if (plan.emoji !== "none") counts.emoji += 1;
        if (plan.stretch) counts.stretch += 1;
        if (plan.act === "reflex") counts.reflex += 1;
        if (plan.act === "plain") counts.plain += 1;
        if (plan.act === "observation") counts.observation += 1;
        if (plan.act === "echo") counts.echo += 1;
      }
      const out = {
        energy: room.energy(),
        phase: room.reaction().phase,
        one: pct(counts.one, counts.n),
        le3: pct(counts.le3, counts.n),
        ge8: pct(counts.ge8, counts.n),
        mean: Number((counts.words / counts.n).toFixed(2)),
        caps: pct(counts.caps, counts.n),
        lower: pct(counts.lower, counts.n),
        natural: pct(counts.natural, counts.n),
        question: pct(counts.question, counts.n),
        emoji: pct(counts.emoji, counts.n),
        stretch: pct(counts.stretch, counts.n),
        reflex: pct(counts.reflex, counts.n),
        plain: pct(counts.plain, counts.n),
        observation: pct(counts.observation, counts.n),
        echo: pct(counts.echo, counts.n),
      };
      console.log(`     ${condition.padEnd(7)} energy ${out.energy.padEnd(7)} phase ${out.phase.padEnd(11)} 1w ${out.one}% <=3 ${out.le3}% >=8 ${out.ge8}% mean ${out.mean} | caps ${out.caps}% lower ${out.lower}% natural ${out.natural}% | q ${out.question}% emoji ${out.emoji}% stretch ${out.stretch}% | reflex ${out.reflex}% plain ${out.plain}% obs ${out.observation}% echo ${out.echo}%`);
      return out;
    };
    const steady = summarise("steady");
    const spike = summarise("spike");
    const quiet = summarise("quiet");
    const ref = reference.metrics;
    check("steady: one-word share tracks the corpus", steady.one >= ref.length.oneWord - 15 && steady.one <= ref.length.oneWord + 12, `${steady.one}% vs ${ref.length.oneWord}%`);
    check("steady: three-or-fewer share tracks the corpus", steady.le3 >= ref.length.leThree - 15 && steady.le3 <= 92, `${steady.le3}% vs ${ref.length.leThree}%`);
    check("steady: long tail stays small", steady.ge8 <= 12, `${steady.ge8}%`);
    check("steady: caps share tracks the corpus", steady.caps >= ref.casing.caps - 15 && steady.caps <= ref.casing.caps + 15, `${steady.caps}% vs ${ref.casing.caps}%`);
    check("steady: questions are rare", steady.question <= 15, `${steady.question}%`);
    check("steady: emoji are occasional", steady.emoji >= 4 && steady.emoji <= 25, `${steady.emoji}% vs ${ref.emoji}%`);
    check("steady: stretching tracks the corpus", steady.stretch >= 10 && steady.stretch <= 40, `${steady.stretch}% vs ${ref.stretch}%`);
    check("spike: reflexes dominate", spike.reflex + spike.echo >= 90, `${spike.reflex + spike.echo}%`);
    check("spike: one-word share rises", spike.one > steady.one + 15, `${spike.one}% vs ${steady.one}%`);
    check("spike: no questions", spike.question === 0, `${spike.question}%`);
    check("spike: caps share rises with the moment", spike.caps > steady.caps, `${spike.caps}% vs ${steady.caps}%`);
    check("quiet: messages get longer", quiet.mean > steady.mean, `${quiet.mean} vs ${steady.mean} words`);
    check("quiet: caps share falls", quiet.caps < steady.caps, `${quiet.caps}% vs ${steady.caps}%`);
    check("quiet: plain remarks are more common", quiet.plain > steady.plain, `${quiet.plain}% vs ${steady.plain}%`);
    check("plain remarks exist in every condition", steady.plain > 5 && quiet.plain > 5, `${steady.plain}% / ${quiet.plain}%`);
  }

  // ==================================================================================
  scenario("A2. Realised SENT distribution over a 40-minute steady session (plan-following model)");
  {
    const STREAMER = ["yo we live", "minecraft today", "im going mining", "bro a creeper", "chat where do i even find diamonds", "ok im lost", "found a village lets go", "the villagers are staring at me", "im gonna build a house", "this house is ugly ngl", "ok diamonds time", "wait is that lava", "nah im good", "one more cave", "my pickaxe broke", "ok crafting", "who put a zombie there", "bed time", "morning already", "im so bad at this"];
    const VIEWERS = [["v1", "minecraft W"], ["v2", "dig down"], ["v3", "lol"], ["v1", "y level 11"], ["v2", "watch out"], ["v3", "torches"], ["v1", "lmao"], ["v2", "build a dirt hut"], ["v3", "nice"], ["v1", "he walked past iron"], ["v2", "rip"], ["v3", "creeper behind you"], ["v1", "W"], ["v2", "nooo"], ["v3", "that took forever"]];
    const h = makeHarness(planFollowingModel, { slots: [1, 2, 3, 4, 5, 6], minInterval: 6, maxInterval: 12, latencyMs: 2500, sendLatencyMs: 900, logins: { 1: "amberyourfav", 2: "aydrmann_10", 3: "kelvin_tv", 4: "nova_sleeps", 5: "quietpat", 6: "zed_zed" } });
    const duration = 40 * 60_000;
    let t = 0;
    let s = 0;
    while (t < duration) {
      const line = STREAMER[s % STREAMER.length] + (s >= STREAMER.length ? ` ${Math.floor(s / STREAMER.length)}` : "");
      global.setTimeout(() => h.state.chat.push({ author: CHANNEL, text: line, at: vnow }), t);
      s += 1;
      t += 20_000;
    }
    t = 6_000;
    let v = 0;
    while (t < duration) {
      const [author, text] = VIEWERS[v % VIEWERS.length];
      const line = text + (v >= VIEWERS.length ? ` ${Math.floor(v / VIEWERS.length)}` : "");
      global.setTimeout(() => h.state.chat.push({ author, text: line, at: vnow }), t);
      v += 1;
      t += 12_000;
    }
    // A few genuine spikes: four viewers inside two seconds.
    for (const at of [300_000, 900_000, 1_500_000, 2_100_000]) {
      global.setTimeout(() => {
        for (const [who, what] of [["v4", "NOOOO"], ["v5", "rip"], ["v6", "LMAOOO"], ["v7", "creeper"]]) h.state.chat.push({ author: who, text: what, at: vnow });
      }, at);
    }
    h.bot["isRunning"] = false;
    h.bot.start();
    await runUntil(vnow + duration);
    h.bot.stop();

    const status = h.bot.getStatus();
    const r = status.realised;
    const w = r.session;
    const ref = reference.metrics;
    console.log(`     ${status.sent} sent, ${status.modelCalls} model calls, ${status.stayedQuiet} silent, ${status.skippedRepeats} dropped, ${status.cheapSkips} cheap skips`);
    console.log(`     realised   1w ${w.oneWord}% <=3 ${w.leThree}% >=8 ${w.geEight}% mean ${w.meanWords} median ${w.medianWords} | caps ${w.caps}% lower ${w.lower}% mixed ${w.mixed}% | punct ${w.punctuation}% q ${w.question}% stretch ${w.stretch}% emoji ${w.emoji}% emote-only ${w.emoteOnly}%`);
    console.log(`     reference  1w ${ref.length.oneWord}% <=3 ${ref.length.leThree}% >=8 ${ref.length.geEight}% mean ${ref.length.meanWords} median ${ref.length.medianWords} | caps ${ref.casing.caps}% lower ${ref.casing.lower}% mixed ${ref.casing.mixed}% | punct ${ref.punctuation.any}% q ${ref.question}% stretch ${ref.stretch}% emoji ${ref.emoji}% emote-only ${ref.emoteOnly}%`);
    console.log(`     cost       ${r.cost.callsPerSent} calls/sent, ${r.cost.inputTokensPerSent} input tok/sent, ${r.cost.outputTokensPerSent} output tok/sent, p50 ${r.cost.latencyP50Ms}ms p95 ${r.cost.latencyP95Ms}ms, silence ${(r.cost.silenceRate * 100).toFixed(0)}%, dropped ${(r.cost.droppedRate * 100).toFixed(0)}% (stale ${r.cost.stale}, dup ${r.cost.duplicates}, semantic ${r.cost.semanticDuplicates}, over-length ${r.cost.overLength})`);
    if (r.warnings.length) console.log(`     warnings   ${r.warnings.join("; ")}`);
    if (r.quality.length) console.log(`     quality    ${r.quality.join("; ")}`);
    const reasons = new Map();
    for (const d of h.bot["allDecisions"] ?? []) {
      if (d.outcome === "sent") continue;
      const key = `${d.outcome}: ${d.reason.replace(/\d+/g, "N").replace(/"[^"]*"/g, '"…"').replace(/\(.*\)/, "").slice(0, 60)}`;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    for (const [key, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`     ${String(n).padStart(4)}  ${key}`);
    check("a long session sends a sample large enough to measure", w.sample >= 60, `${w.sample}`);
    check("realised one-word share is in the corpus band", w.oneWord >= ref.length.oneWord - 18 && w.oneWord <= ref.length.oneWord + 15, `${w.oneWord}% vs ${ref.length.oneWord}%`);
    check("realised three-or-fewer share is in the corpus band", w.leThree >= ref.length.leThree - 15, `${w.leThree}% vs ${ref.length.leThree}%`);
    check("realised long tail is not bloated", w.geEight <= ref.length.geEight + 8, `${w.geEight}% vs ${ref.length.geEight}%`);
    check("realised caps share is in the corpus band", w.caps >= ref.casing.caps - 18 && w.caps <= ref.casing.caps + 18, `${w.caps}% vs ${ref.casing.caps}%`);
    check("realised question rate is low", w.question <= 12, `${w.question}% vs ${ref.question}%`);
    check("realised punctuation is rare", w.punctuation <= 15, `${w.punctuation}% vs ${ref.punctuation.any}%`);
    check("realised emoji rate is in the corpus band", w.emoji <= ref.emoji + 12, `${w.emoji}% vs ${ref.emoji}%`);
    check("silence happens", r.cost.silence > 0, `${r.cost.silence}`);
    check("model calls per sent message stay near one", r.cost.callsPerSent < 1.5, `${r.cost.callsPerSent}`);
    check("no distribution warning fires on a compliant model", r.warnings.length === 0, r.warnings.join("; "));
    check("every account is a different person", new Set(h.state.injected.map((i) => i.slot)).size === 6);
    const perIdentity = new Map();
    for (const rec of h.bot["metrics"].recent(500)) perIdentity.set(rec.identity, (perIdentity.get(rec.identity) ?? 0) + 1);
    check("sent records are keyed by login, not slot", [...perIdentity.keys()].every((k) => !/^slot:/.test(k)), [...perIdentity.keys()].join(", "));
  }

  // ==================================================================================
  scenario("B1. Streamer returns after an absence");
  {
    const h = makeHarness("wait u back?");
    h.say(CHANNEL, "yo im back");
    advance(1000);
    h.say(CHANNEL, "finally streaming again");
    await h.turn();
    const prompt = h.lastPrompt();
    check("the return is in the ledger as a fact", /Established by the streamer.*absence/.test(prompt), prompt.match(/Established[^\n]*/)?.[0] ?? "no ledger line");
    check("asking whether they are back is not sent", h.state.injected.length === 0, h.state.injected.map((i) => i.text).join(" | "));
    const reason = h.decisions().find((d) => d.outcome === "dropped")?.reason ?? "";
    check("the drop names the established fact", /already established \(absence/.test(reason), reason);
    // "where were you" is a legitimate question after "im back": nothing in
    // the ledger answers it, so it must not be closed by the absence fact.
    const g = makeHarness("where were you");
    g.say(CHANNEL, "yo im back");
    await g.turn();
    check("a question the return does not answer is still allowed through the ledger", !g.decisions().some((d) => /already established/.test(d.reason)), g.decisions().map((d) => d.reason).join(" | "));
  }

  scenario("B2. Streamer establishes facts; chat must not re-ask them");
  {
    const h = makeHarness((prompt) => (h.state.prompts.length === 1 ? "who did you go with" : "how long were you there"));
    h.say(CHANNEL, "was on holiday, italy");
    advance(2000);
    h.say(CHANNEL, "went with my friends lol it was tuff");
    const stream = h.bot["stream"];
    await h.turn();
    const facts = stream.establishedFacts().map((f) => `${f.subject}=${f.value}`);
    check("location, company and quality are extracted from the streamer's own words", facts.some((f) => /trip.location=italy/i.test(f)) && facts.some((f) => /trip.company=friends/.test(f)) && facts.some((f) => /quality=tuff/.test(f)), facts.join(", "));
    check("the company question is dropped as already established", h.decisions().some((d) => /already established \(trip\.company/.test(d.reason)), h.decisions().map((d) => d.reason).join(" | "));
    check("the prompt carries the facts compactly", /Established by the streamer[^\n]*company = friends/.test(h.lastPrompt()));
    const stream2 = new StreamState(CHANNEL);
    stream2.ingestChatLine("i went alone actually", "streamer");
    check("a later streamer line replaces the fact", stream2.establishedFacts().some((f) => f.subject === "trip.company" && /alone/.test(f.value)));
    stream2.ingestChatLine("he went with his cousin", "viewer");
    check("a viewer claim never displaces a streamer fact", stream2.establishedFacts().find((f) => f.subject === "trip.company")?.value === "alone");
    check("the viewer claim is kept apart as a claim", stream2.openClaims().length === 0 || stream2.openClaims().every((c) => c.type === "claim"));
    const stream3 = new StreamState(CHANNEL);
    stream3.ingestChatLine("bro went with his cousin i think", "viewer");
    check("viewer speculation is a claim, not a fact", stream3.establishedFacts().length === 0 && stream3.openClaims().length === 1);
  }

  scenario("B3. A viewer already asked the obvious question");
  {
    const h = makeHarness("did you go alone or with friends");
    h.say(CHANNEL, "was on holiday, italy");
    advance(1000);
    h.say("amberyourfav", "who went with you");
    let dropped = [];
    for (let i = 0; i < 20 && dropped.length === 0; i += 1) {
      await h.turn();
      dropped = h.decisions().filter((d) => d.outcome === "dropped");
    }
    check("the paraphrase is never sent", h.state.injected.length === 0);
    check("it is dropped as a duplicate", dropped.some((d) => /duplicate/.test(d.reason)), dropped.map((d) => d.reason).join(" | "));
    check("the open question is shown so the model does not re-ask", /not yet answered[\s\S]*who went with you/.test(h.lastPrompt()));
  }

  scenario("B4. Streamer corrects chat");
  {
    const h = makeHarness("(nothing)");
    h.say("bot1", "the dj carries every time");
    advance(1000);
    h.say(CHANNEL, "no music is being played bru fym");
    await h.turn();
    const prompt = h.lastPrompt();
    check("the correction is quoted verbatim as the streamer's line", /THE STREAMER typed[^\n]*no music is being played/.test(prompt));
    check("the correction is marked as fact", /that bit is dead/.test(prompt));
    check("the ledger records the negation", h.bot["stream"].establishedFacts().some((f) => f.subject === "music" && f.negated));
    check("our own line is labelled as ours, not as evidence", /bot1 \[one of your accounts\]: the dj carries/.test(prompt));
  }

  scenario("B5. Gameplay failure: several real viewers react at once");
  {
    const h = makeHarness((prompt) => "rip");
    h.say(CHANNEL, "ok mining");
    await h.turn();
    advance(4000);
    h.say("v1", "NOOOO");
    h.say("v2", "rip");
    h.say("v3", "LMAOOO");
    h.say("v4", "creeper");
    // Poll so the burst is ingested at the same instant.
    await h.bot["pollChat"]();
    const reaction = h.bot["room"].reaction();
    check("a burst from several real people starts a reaction", reaction.phase === "spike", `phase ${reaction.phase}, salience ${reaction.salience.toFixed(2)}`);
    const opportunity = scoreOpportunity({ room: h.bot["room"], stream: h.bot["stream"], lastSentAt: vnow - 30_000, intervalMs: 10_000 });
    check("the spike is a strong opportunity", opportunity.score >= 0.6, `${opportunity.score.toFixed(2)}: ${opportunity.reasons.join(", ")}`);
    check("the spike justifies a burst before the interval", opportunity.burst === true);
    await h.turn();
    const prompt = h.lastPrompt();
    check("the plan is a reflex or an echo", /This is a reflex|Echo of/.test(prompt), prompt.match(/- This is[^\n]*/)?.[0]);
    check("the plan is one or two words", /Length: one word|Length: about [12] words/.test(prompt) || /Echo of/.test(prompt), prompt.match(/- Length[^\n]*/)?.[0]);
    check("no question during a spike", /- Not a question\./.test(prompt));
    check("the room's phase is named", /spike of a reaction/.test(prompt));
    advance(12_000);
    check("the reaction moves to elaboration", h.bot["room"].reaction().phase === "elaboration");
    advance(20_000);
    check("then decays", h.bot["room"].reaction().phase === "decay");
    advance(40_000);
    check("then the room is ordinary again", h.bot["room"].reaction().phase === "idle");
  }

  scenario("B6. Pile-on is convergence, not cloning");
  {
    const room = new Room(CHANNEL);
    const own = new Set(["bot1", "bot2"]);
    room.ingest([{ author: CHANNEL, text: "ok mining", at: vnow - 30_000 }], own);
    advance(1000);
    room.ingest([{ author: "v1", text: "NOOOO", at: vnow }, { author: "v2", text: "W", at: vnow }, { author: "v3", text: "rip", at: vnow }, { author: "v4", text: "lol", at: vnow }], own);
    check("the burst is a spike", room.reaction().phase === "spike");
    const first = room.isDuplicate("W", "pile_on", { pileOn: true });
    check("one account may echo a real viewer's token during the spike", first.duplicate === false && first.pileOn === true, JSON.stringify(first));
    room.claim("W", "pile_on", 1, "bot1");
    const second = room.isDuplicate("W", "pile_on", { pileOn: true });
    check("a second echo of the same token is a duplicate", second.duplicate === true && second.level === "exact");
    const third = room.isDuplicate("rip", "pile_on", { pileOn: true });
    check("the pile-on allowance is spent for this event", third.duplicate === true, JSON.stringify(third));
    const idle = new Room(CHANNEL);
    idle.ingest([{ author: "v1", text: "W", at: vnow - 5_000 }], own);
    check("outside a spike an immediate exact echo stays a duplicate", idle.isDuplicate("W", "pile_on", { pileOn: true }).duplicate === true);
  }

  scenario("B7. Quiet period: nothing is invented");
  {
    // The hold scales with the configured interval (four of them, capped at
    // 45s), so the scenario states an interval rather than relying on the
    // harness default of 1s — at a 1–2s setting a 45s hold would be the
    // setting being overruled.
    const h = makeHarness("lol", { minInterval: 10, maxInterval: 20 });
    h.say(CHANNEL, "anyway");
    await h.turn();
    check("one message goes out", h.state.injected.length === 1);
    advance(10_000);
    let skips = 0;
    for (let i = 0; i < 5; i += 1) {
      const before = h.state.prompts.length;
      await h.turn();
      if (h.state.prompts.length === before) skips += 1;
      advance(5_000);
    }
    check("nothing else is generated while nothing new happens", skips === 5, `${skips}/5 skipped`);
    check("the skip is free", h.bot.getStatus().cheapSkips >= 5);
    advance(60_000);
    await h.turn();
    check("a long silence is eventually broken", h.state.prompts.length === 2, `${h.state.prompts.length} prompts`);
  }

  scenario("B8. Topic change while generating makes the candidate stale");
  {
    let metaCalls = 0;
    const h = makeHarness(async () => {
      // The category changes while the model is thinking.
      h.bot["stream"].ingestMetadata({ category: "Just Chatting", title: "chatting now" });
      return "y level too high";
    });
    h.say(CHANNEL, "ok mining");
    h.bot["stream"].ingestMetadata({ category: "Minecraft", title: "mining", live: true });
    await h.turn();
    check("the candidate is dropped as stale", h.state.injected.length === 0 && h.decisions().some((d) => /stale: the streamer established something new/.test(d.reason)), h.decisions().map((d) => d.reason).join(" | "));
    check("the change is recorded", h.bot["stream"].recentChanges().some((c) => /category: Just Chatting/.test(c.what)));
    void metaCalls;
  }

  scenario("B9. Staleness is semantic, not a message count");
  {
    const h = makeHarness(async () => {
      // Two people trading reflexes, not a crowd starting a reaction.
      for (let i = 0; i < 6; i += 1) h.say(`late${i % 2}`, ["lol", "W", "😭", "lmao", "L", "ok"][i]);
      return "true";
    });
    h.say(CHANNEL, "ok mining");
    await h.turn();
    check("six low-information lines do not invalidate a considered message", h.state.injected.length === 1, h.decisions().map((d) => d.reason).join(" | "));

    const g = makeHarness(async () => {
      g.say(CHANNEL, "nah i went with friends");
      return "did you go alone";
    });
    g.say(CHANNEL, "was on holiday, italy");
    await g.turn();
    check("one streamer correction invalidates instantly", g.state.injected.length === 0 && g.decisions().some((d) => /stale/.test(d.reason)), g.decisions().map((d) => d.reason).join(" | "));

    const k = makeHarness(async () => {
      for (let i = 0; i < 3; i += 1) k.say(`late${i}`, ["he found diamonds finally", "wait thats a ravine below him", "the pickaxe is about to break"][i]);
      return "roof looks fine";
    });
    k.say(CHANNEL, "ok house time");
    await k.turn();
    check("three informative real lines invalidate a considered message", k.state.injected.length === 0, k.decisions().map((d) => d.reason).join(" | "));
  }

  scenario("B10. A real viewer makes a joke; a reply goes to them, not the streamer");
  {
    const h = makeHarness("lmaooo");
    h.say(CHANNEL, "ok house time");
    advance(2000);
    h.say("v1", "he built a dirt tower again lmao");
    await h.turn();
    const prompt = h.lastPrompt();
    check("the viewer's line is the latest real line", /A real viewer \(v1\) typed[^\n]*dirt tower/.test(prompt));
    check("the message may be aimed at the viewer or the room, never with @", !/Do not use @[^\n]*@/.test(prompt) && /Aimed at|Said to the room|Not addressed/.test(prompt));
    const room = h.bot["room"];
    room.ingest([{ author: "v2", text: "@amberyourfav facts", at: vnow }], new Set(["amberyourfav"]));
    check("a mention of one of our accounts is tracked", room.mentionedRecently("amberyourfav") !== null);
  }

  scenario("B11. Streamer answers a question: it is closed");
  {
    const h = makeHarness("was it worth it");
    h.say("v1", "was it worth it");
    advance(2000);
    h.say(CHANNEL, "it was so fun honestly");
    await h.turn();
    const room = h.bot["room"];
    check("the question is no longer open", room.openQuestions().length === 0, room.openQuestions().join(" | "));
    check("quality is now a fact", h.bot["stream"].establishedFacts().some((f) => f.subject === "quality"));
    check("re-asking is dropped", h.state.injected.length === 0, h.decisions().map((d) => d.reason).join(" | "));
  }

  scenario("B12. Ambiguous slang: the lexicon separates near-neighbours");
  {
    const kb = new KnowledgeBase();
    const hints = kb.relevant(["reflex", "disbelief", "streamer-said"], ["firemkr [STREAMER]: i beat him first try", "v1: nah"]);
    check("the nah family is retrieved when the room says nah", hints.some((h) => /`nah`/.test(h)), hints.join(" | "));
    check("the disagreement/disbelief split is offered", hints.some((h) => /`nah` vs `NAHHH`/.test(h)), hints.join(" | "));
    check("at most a handful of lines", hints.length <= 5, `${hints.length}`);
    const plain = kb.relevant(["plain", "quiet"], ["firemkr [STREAMER]: anyway"]);
    check("a plain remark in a quiet room gets little or nothing", plain.length <= 2, plain.join(" | "));
  }

  scenario("B13. Emote codes: only what rendered here");
  {
    const h = makeHarness("kaicQM W firemkrHype");
    h.say(CHANNEL, "ok mining");
    await h.turn();
    check("unseen emote codes are stripped, the rest survives", h.state.injected[0]?.text === "W", h.state.injected[0]?.text);
    const g = makeHarness("firemkrHype W");
    g.say("v1", "firemkrHype firemkrHype", { emotes: ["firemkrHype", "firemkrHype"] });
    advance(1000);
    g.say(CHANNEL, "ok mining");
    await g.turn();
    check("an emote that rendered in this channel is allowed", g.state.injected[0]?.text === "firemkrHype W", g.state.injected[0]?.text);
    check("the prompt offers it as a known code", /Emote codes that exist in this channel[^\n]*firemkrHype/.test(g.lastPrompt()));
    check("the room counts it", g.bot["room"].observedEmotes()[0]?.code === "firemkrHype");
  }

  scenario("B14. Over-composition against a one-word plan is dropped locally");
  {
    const persona = personaFor("amberyourfav", 1);
    const plan = { lengthClass: "one", emoteOnly: null };
    check("seven words against a one-word plan is over length", overLength("honestly that roof is a war crime", plan) === true);
    check("two words against a one-word plan is fine", overLength("oh no", plan) === false);
    check("a long plan accepts a sentence", overLength("honestly that roof is a war crime and he knows it", { lengthClass: "long", emoteOnly: null }) === false);
    void persona;
  }

  // ==================================================================================
  scenario("C1. Local semantic fingerprint");
  {
    const sim = (a, b) => cosine(fingerprint(a), fingerprint(b));
    const pairs = [
      ["did you enjoy the trip", "was the trip enjoyable", true],
      ["are you going to post the pictures", "gonna post the pics or nah", true],
      ["is that house finished yet", "house finished or nah", true],
      ["he built a dirt tower again", "the villagers are staring at him", false],
      ["worth it or nah", "what game is this", false],
      ["he found diamonds finally", "the pickaxe is about to break", false],
      ["that roof is crooked lol", "the villagers are judging him", false],
      ["torches would help in this cave", "he keeps walking past iron", false],
    ];
    for (const [a, b, expected] of pairs) {
      const s = sim(a, b);
      const fpA = fingerprint(a);
      const fpB = fingerprint(b);
      const eligible = fpA && fpB;
      check(`${expected ? "paraphrase" : "different"}: "${a}" / "${b}"`, expected ? eligible && s >= FINGERPRINT_THRESHOLD : !eligible || s < FINGERPRINT_THRESHOLD, `similarity ${s.toFixed(2)}`);
    }
    const room = new Room(CHANNEL);
    room.ingest([{ author: "v1", text: "how long were you in italy for", at: vnow }], new Set());
    const verdict = room.isDuplicate("how many days did you spend in italy", "ask_streamer");
    check("the room catches a re-asked question through the concept map", verdict.duplicate && (verdict.level === "paraphrase" || verdict.level === "conversational"), JSON.stringify(verdict));
    room.ingest([{ author: "v2", text: "are you going to post the pictures", at: vnow }], new Set());
    const para = room.isDuplicate("gonna post the pics or nah", "ask_streamer");
    check("and a paraphrase through the fingerprint", para.duplicate === true, JSON.stringify(para));
    const shortRoom = new Room(CHANNEL);
    shortRoom.ingest([{ author: "v1", text: "lol", at: vnow - 60_000 }], new Set());
    check("a real viewer's 'lol' from a minute ago does not block ours", shortRoom.isDuplicate("lol", "react").duplicate === false);
    shortRoom.ingest([{ author: "bot1", text: "lol", at: vnow - 30_000 }], new Set(["bot1"]));
    check("our own 'lol' from half a minute ago does", shortRoom.isDuplicate("lol", "react").duplicate === true);
    const started = process.hrtime.bigint();
    for (let i = 0; i < 2000; i += 1) fingerprint(`message number ${i} about diamonds and creepers in the cave`);
    const perCall = Number(process.hrtime.bigint() - started) / 2000 / 1000;
    check("fingerprinting costs microseconds", perCall < 200, `${perCall.toFixed(1)}µs per message`);
  }

  scenario("C2. Intent is derived, never asked");
  {
    const plan = (over) => ({ act: "reaction", target: "none", emotes: [], emoteOnly: null, ...over });
    check("a question to the room is ask_chat", deriveIntent("chat what game is this", plan()) === "ask_chat");
    check("a question otherwise is ask_streamer", deriveIntent("worth it or nah", plan()) === "ask_streamer");
    check("emoji only is emote_reaction", deriveIntent("😭😭", plan()) === "emote_reaction");
    check("an echo is a pile_on", deriveIntent("W", plan({ act: "echo" })) === "pile_on");
    check("an imperative is a request", deriveIntent("play the song", plan()) === "request");
    check("two words is a react", deriveIntent("oh no", plan()) === "react");
    check("a longer plain remark is an observation", deriveIntent("that roof is crooked", plan({ act: "plain" })) === "observation");
    check("the model's text is taken as-is", parseMessage("lol") === "lol");
    check("a legacy label is stripped if it comes back", parseMessage("react | lol") === "lol");
    check("a pipe inside a message survives", parseMessage("a | b") === "a | b");
    check("declining is null", parseMessage("(nothing)") === null);
    check("only the first line counts", parseMessage("W\n\nBecause it was good") === "W");
  }

  scenario("C3. Identity is the login, not the slot");
  {
    const a = personaFor("amberyourfav", 3);
    const b = personaFor("amberyourfav", 9);
    const c = personaFor("someoneelse", 3);
    const keys = ["talkFrequency", "questionBias", "verbosity", "capsBias", "friendliness"];
    check("the same login is the same person in a different slot", keys.every((k) => a[k] === b[k]) && a.habits.apostrophes === b.habits.apostrophes);
    check("a different login in the same slot is a different person", keys.some((k) => a[k] !== c[k]));
    check("traits stay off the extremes", keys.every((k) => a[k] > 0.05 && a[k] < 0.95));
    const mood = newSessionMood();
    const samples = Array.from({ length: 200 }, () => effectiveTrait(a, mood, "friendliness", seededRandom));
    const spread = Math.max(...samples) - Math.min(...samples);
    check("session variation moves around the baseline without leaving it", spread > 0.05 && spread < 0.4 && samples.every((s) => Math.abs(s - a.friendliness) < 0.35), `spread ${spread.toFixed(2)}`);
    const habits = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => describeHabits(personaFor(`login${i}`, i)));
    check("typing habits are described for some people and not others", habits.some((h) => h !== null) && habits.some((h) => h === null), habits.filter(Boolean).join(" / "));
    const emoji = personaFor("amberyourfav", 1).habits.emojiPreference;
    check("emoji preference comes from the room's own emoji", emoji.every((e) => ["😂", "🤣", "😭", "😍", "😁", "🥰", "❤"].includes(e)), emoji.join(""));
  }

  scenario("C4. Metrics warnings fire on drift, not on noise");
  {
    const metrics = new Metrics();
    const record = (text, extra = {}) => metrics.recordSent({ at: vnow, slot: 1, identity: "amberyourfav", text, style: styleOf(text), intent: "other", act: "plain", target: "streamer", phase: "idle", slang: [], topic: null, inputTokens: 3000, outputTokens: 5, latencyMs: 2000, ...extra });
    for (let i = 0; i < 40; i += 1) record(`why did you go there and what did you do for the whole week ${i}?`);
    const report = metrics.report(reference);
    check("a run of long questions warns about question rate", report.warnings.some((w) => /question rate/.test(w)), report.warnings.join("; "));
    check("and about the long tail", report.warnings.some((w) => /long-message tail/.test(w)));
    check("and about missing caps", report.warnings.some((w) => /caps share materially below/.test(w)));
    check("session quality flags the persona asking repeatedly", report.quality.some((q) => /asking repeatedly/.test(q)), report.quality.join("; "));
    check("and consecutive streamer-directed messages", report.quality.some((q) => /consecutive streamer-directed/.test(q)));
    const fresh = new Metrics();
    for (let i = 0; i < 10; i += 1) fresh.recordSent({ at: vnow, slot: 1, identity: "x", text: "lol", style: styleOf("lol"), intent: "react", act: "reflex", target: "none", phase: "idle", slang: ["lol"], topic: null, inputTokens: 1, outputTokens: 1, latencyMs: 1 });
    check("too small a sample produces no warnings", fresh.report(reference).warnings.length === 0);
  }

  scenario("C5. Profiles");
  {
    const lib = new ProfileLibrary();
    const jc = lib.select("Just Chatting", "chaotic");
    const small = lib.select("Just Chatting", "quiet");
    const game = lib.select("Minecraft", "steady");
    check("a busy Just Chatting room uses the calibrated profile", jc.id === "just-chatting-large" && jc.calibrated === true);
    check("a quiet room uses the small-conversational profile, marked uncalibrated", small.id === "small-conversational" && small.calibrated === false, small.measuredFrom);
    check("a game category uses the gaming profile, marked uncalibrated", game.id === "gaming" && game.calibrated === false);
    check("uncalibrated profiles borrow measured numbers rather than inventing them", small.metrics.length.oneWord === jc.metrics.length.oneWord && /borrowed/.test(small.measuredFrom));
    check("the calibrated profile has a dated snapshot", /\d{4}-\d{2}-\d{2}/.test(jc.measuredFrom), jc.measuredFrom);
  }

  scenario("C6. Opportunity scoring is small and legible");
  {
    const { room, stream } = fixtureRoom("steady");
    const due = scoreOpportunity({ room, stream, lastSentAt: vnow - 30_000, intervalMs: 10_000 });
    check("a due turn in a live room clears the threshold", due.score >= OPPORTUNITY_THRESHOLD, `${due.score.toFixed(2)}: ${due.reasons.join(", ")}`);
    const recent = scoreOpportunity({ room, stream, lastSentAt: vnow - 2_000, intervalMs: 10_000 });
    check("speaking a moment ago lowers it", recent.score < due.score, `${recent.score.toFixed(2)}`);
    const quiet = fixtureRoom("quiet");
    advance(60_000);
    const dead = scoreOpportunity({ room: quiet.room, stream: quiet.stream, lastSentAt: vnow - 20_000, intervalMs: 10_000 });
    check("a dead room with nothing new is near zero", dead.score <= 0.05, `${dead.score.toFixed(2)}: ${dead.reasons.join(", ")}`);
    const patient = scoreOpportunity({ room: quiet.room, stream: quiet.stream, lastSentAt: vnow - 120_000, intervalMs: 10_000 });
    check("after a long silence it is allowed again", patient.score >= OPPORTUNITY_THRESHOLD, `${patient.score.toFixed(2)}: ${patient.reasons.join(", ")}`);
    check("every score lists its reasons", due.reasons.length > 0 && dead.reasons.length > 0);
  }

  scenario("C7. Prompt size");
  {
    const kb = new KnowledgeBase();
    const system = kb.getBrief();
    const h = makeHarness("lol");
    h.say(CHANNEL, "ok mining");
    h.say("v1", "y level 11");
    await h.turn();
    const user = h.lastPrompt();
    console.log(`     system ${system.length} chars (~${Math.ceil(system.length / 4)} tokens), user ${user.length} chars (~${Math.ceil(user.length / 4)} tokens)`);
    check("the system block is under 3.5k tokens", system.length / 4 < 3500, `${Math.ceil(system.length / 4)}`);
    check("the user block is under 1k tokens", user.length / 4 < 1000, `${Math.ceil(user.length / 4)}`);
    check("the model is never asked for a label", !/<intent>/.test(user) && !/where <intent> is one of/.test(user));
    check("the model is told to reply with the text only", /message text only/.test(user));
    check("the system block still carries the anti-robot list", /Anti-robot constraints/.test(system));
    check("the system block still carries the room's character", /Character of the room/.test(system));
  }

  console.log("\n" + "-".repeat(64));
  if (failures.length === 0) {
    console.log(`${passed} behaviour checks passed.`);
  } else {
    console.log(`${passed} passed, ${failures.length} FAILED:`);
    for (const failure of failures) console.log("  - " + failure);
    process.exitCode = 1;
  }
  realSetTimeout(() => process.exit(process.exitCode ?? 0), 10);
})();
