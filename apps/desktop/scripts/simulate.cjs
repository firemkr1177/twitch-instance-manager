/**
 * Offline conversation simulator for auto mode.
 *
 * Runs the real pipeline — room state, saturation, persona selection, dedup,
 * vocabulary enforcement, staleness — against a scripted fake model and a fake
 * Twitch. The model is deliberately uncooperative: it returns duplicates,
 * excluded vocabulary and wrong-channel emotes on purpose, so what is being
 * tested is whether the guards catch them, not whether a good model behaves.
 *
 *   node apps/desktop/scripts/simulate.cjs
 */

const Module = require("module");
const path = require("node:path");

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "electron") {
    return {
      app: { getPath: () => path.join(__dirname, "__no_such_userdata__") },
      clipboard: { readText: () => "", writeText: () => {} },
      net: { request: () => { throw new Error("network not available in tests"); } },
      safeStorage: { isEncryptionAvailable: () => false },
    };
  }
  return originalLoad.call(this, request, ...rest);
};

const dist = path.join(__dirname, "..", "dist", "main");
const { BotManager, parseReply, isQuestion } = require(path.join(dist, "bot.js"));
const { Room } = require(path.join(dist, "room.js"));
const { personaFor, describePersona, sampleLength } = require(path.join(dist, "personas.js"));
const { KnowledgeBase } = require(path.join(dist, "knowledge.js"));
const { ProviderManager } = require(path.join(dist, "providers", "manager.js"));

// --- tiny assertion harness -------------------------------------------------

let passed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name + (detail ? ` — ${detail}` : ""));
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function scenario(name) {
  console.log("\n" + name);
}

// --- fakes ------------------------------------------------------------------

const CHANNEL = "firemkr";

function makeHarness(replies, options = {}) {
  const state = {
    chat: [],
    prompts: [],
    injected: [],
    replyIndex: 0,
  };

  const views = {
    readChat: async () => state.chat.map((line) => ({ author: line.author, text: line.text })),
    sendGate: async () => ({ ready: true }),
    injectMessage: async (slot, text) => {
      if (options.onInject) options.onInject(state);
      state.injected.push({ slot, text });
      // A sent message appears in chat, exactly as it would on Twitch.
      state.chat.push({ author: `bot${slot}`, text });
      return { sent: true };
    },
  };

  const store = {
    channel: CHANNEL,
    slots: options.slots ?? [1, 2, 3, 4, 5],
    minChatters: 0,
    minInterval: 1,
    maxInterval: 1,
    autoModeEnabled: true,
  };

  const claude = {
    isRateLimited: () => false,
    generateComment: async (prompt) => {
      state.prompts.push(prompt);
      const reply = replies[state.replyIndex] ?? replies[replies.length - 1];
      state.replyIndex += 1;
      return typeof reply === "function" ? reply(prompt) : reply;
    },
  };

  const bot = new BotManager(views, store, claude, () => {});
  bot.setAccounts(store.slots.map((slot) => ({ slot, login: `bot${slot}` })));
  bot["isRunning"] = true;
  bot["room"].setBroadcaster(CHANNEL);

  return {
    state,
    bot,
    say(author, text) {
      state.chat.push({ author, text });
    },
    async turn() {
      bot["nextEligibleAt"] = 0;
      await bot["tick"]();
    },
  };
}

// --- A/B/C. Streamer returns, mentions Italy, says it was tuff ---------------

(async () => {
  scenario("A–C. Streamer returns after weeks away and says the trip was tuff");
  {
    const h = makeHarness(["react | (nothing)"]);
    h.say(CHANNEL, "YOOO");
    h.say(CHANNEL, "finally streaming again");
    h.say(CHANNEL, "was on holiday, italy");
    h.say(CHANNEL, "friends lol it was tuff");
    await h.turn();

    const prompt = h.state.prompts[0] ?? "";
    check("streamer messages are labelled", prompt.includes(`${CHANNEL} [STREAMER]: YOOO`));
    check(
      "streamer lines are surfaced as the room's source of fact",
      prompt.includes("source of fact") && prompt.includes("it was tuff"),
    );
    check("topics are extracted into the shared state", /current topics:.*italy/i.test(prompt));
    check("silence is honoured", h.state.injected.length === 0);
  }

  // --- D/E. Two viewers already asked about company and quality -------------

  scenario("D–E. Company and quality already asked by other viewers");
  {
    const h = makeHarness([
      // Semantically the same question as the viewer's, worded differently.
      "ask_streamer | did you go alone or with friends",
      "ask_streamer | was it worth it",
      "react | fair",
    ]);
    h.say(CHANNEL, "was on holiday, italy");
    h.say("amberyourfav", "who went with you");
    h.say("aydrmann_10", "was it worth it");
    // Saturation can end a tick before the model is called, so keep going until
    // a candidate has actually been produced and judged.
    let dropped = [];
    for (let i = 0; i < 40 && dropped.length === 0; i += 1) {
      await h.turn();
      dropped = h.bot.getStatus().decisions.filter((d) => d.outcome === "dropped");
    }

    check(
      "paraphrased duplicate question is never sent",
      h.state.injected.length === 0,
      h.state.injected.length > 0 ? `sent "${h.state.injected[0].text}"` : "",
    );
    check(
      "the drop is reported as a duplicate with a level",
      dropped.length > 0 && /duplicate/.test(dropped[dropped.length - 1].reason),
      dropped.length ? dropped[dropped.length - 1].reason : "no dropped decision",
    );
  }

  // --- F. Topic saturation and decay ---------------------------------------

  scenario("F. Topic becomes saturated");
  {
    const h = makeHarness(["ask_streamer | how long were you there"]);
    h.say(CHANNEL, "was on holiday, italy");
    h.say("v1", "who went with you");
    h.say("v2", "was it worth it");
    h.say("v3", "how long you there");
    h.say("v4", "why didnt you post");

    const room = h.bot["room"];
    room.ingest(
      h.state.chat.map((l) => ({ author: l.author, text: l.text })),
      new Set(),
    );
    const saturation = room.saturation();
    check(
      "saturation is detected from distinct angles, not raw counts",
      saturation.saturated === true,
      `covered: ${saturation.covered.join(", ")}`,
    );

    // Saturation deliberately does NOT skip the turn. Blanket-skipping also
    // suppressed jokes and reactions and cost message slots the configured
    // interval had allocated. The narrow fix is in the prompt instead.
    for (let i = 0; i < 10 && h.state.prompts.length === 0; i += 1) await h.turn();
    const prompt = h.state.prompts[0] ?? "";
    check("a saturated topic still produces a turn", prompt !== "");
    check(
      "the prompt states the topic is saturated",
      /saturated/.test(prompt),
      prompt ? "" : "no prompt built",
    );
    check(
      "the prompt refuses another question on a saturated topic",
      prompt.includes("- Not a question."),
    );
  }

  // --- Question pressure ----------------------------------------------------

  scenario("Question distribution");
  {
    const h = makeHarness(["react | fair"]);
    h.say(CHANNEL, "back from italy");
    for (const [who, text] of [
      ["v1", "who went with you"],
      ["v2", "was it worth it"],
      ["v3", "how long were you there"],
      ["v4", "what game is this"],
    ]) {
      h.say(who, text);
    }
    // Saturation suppresses probabilistically, so keep going until a prompt is
    // actually built — the assertion is about the prompt, not about whether
    // this particular tick chose to speak.
    for (let i = 0; i < 40 && h.state.prompts.length === 0; i += 1) await h.turn();
    const prompt = h.state.prompts[0] ?? "";
    check("a prompt was eventually built", prompt !== "");
    check("prompt reports that the room is question-heavy", /% of recent messages are questions/.test(prompt));
    check("prompt forbids another question", prompt.includes("- Not a question."));
  }

  // --- G. Vocabulary exclusion ---------------------------------------------

  scenario("G. Excluded vocabulary never reaches chat");
  {
    const h = makeHarness([
      "react | KEKW everyone asking the same thing",
      "emote_reaction | kaicQM",
      "react | 💀💀",
    ]);
    h.say(CHANNEL, "i fell off the map lol");
    await h.turn();
    const first = h.state.injected[0]?.text ?? "";
    check("KEKW is stripped rather than sent", !/kekw/i.test(first), `sent "${first}"`);
    check("the rest of the message survives", first.includes("everyone asking"), `sent "${first}"`);

    await h.turn();
    const texts = h.state.injected.map((i) => i.text).join(" | ");
    check("a wrong-channel emote code is never sent", !/kaicQM/.test(texts), texts);

    await h.turn();
    const all = h.state.injected.map((i) => i.text).join(" | ");
    check("the excluded skull emoji never reaches chat", !all.includes("💀"), all);
  }

  // --- H. Quiet room, and our side dominating -------------------------------

  scenario("H. Our side is most of the room");
  {
    // ~85-90% ours, but the streamer keeps talking: on a small channel that
    // is what the tool is for, and the opportunity score must not thin it.
    const words = ["anyway", "ok", "lets go", "hmm", "one sec", "back", "ok mining", "found iron", "nice", "wait"];
    let n = 0;
    const h = makeHarness([() => `react | ${words[n++ % words.length]} ${n}`]);
    for (let i = 0; i < 10; i += 1) h.state.chat.push({ author: `bot1`, text: `filler ${i}` });
    h.say(CHANNEL, "anyway");
    let skips = 0;
    for (let i = 0; i < 20; i += 1) {
      h.say(CHANNEL, `streamer line ${i}`);
      const before = h.state.prompts.length;
      await h.turn();
      if (h.state.prompts.length === before) skips += 1;
    }
    check("a room that is mostly us still speaks when real people do", skips < 10, `${skips}/20 ticks skipped for free`);

    // A quiet room where nothing new has been said since our last message is
    // not spoken into just because the interval elapsed.
    const q = makeHarness(["react | w", "react | ok", "react | lol"]);
    q.say(CHANNEL, "anyway");
    let quietSkips = 0;
    for (let i = 0; i < 10; i += 1) {
      const before = q.state.prompts.length;
      await q.turn();
      if (q.state.prompts.length === before) quietSkips += 1;
    }
    check("a dead room is not spoken into on every tick", quietSkips >= 8, `${quietSkips}/10 ticks skipped, ${q.state.injected.length} sent`);
    check("but it gets one message before going quiet", q.state.injected.length >= 1);

    // ~97% ours: almost the entire room. That is thinned, by the score rather
    // than by a coin.
    const g = makeHarness(["react | w"]);
    g.say(CHANNEL, "anyway");
    for (let i = 0; i < 30; i += 1) g.state.chat.push({ author: `bot1`, text: `filler ${i}` });
    g.bot["room"].ingest(
      g.state.chat.map((l) => ({ author: l.author, text: l.text })),
      new Set(["bot1"]),
    );
    let thinned = 0;
    for (let i = 0; i < 20; i += 1) {
      const before = g.state.prompts.length;
      await g.turn();
      if (g.state.prompts.length === before) thinned += 1;
    }
    check("a room that is almost entirely us is thinned", thinned > 10, `${thinned}/20 ticks skipped for free`);
    const reasons = g.bot.getStatus().decisions.map((d) => d.reason).join(" ");
    check("the skip names our share as the reason", /our share/.test(reasons), reasons.slice(0, 120));
  }

  // --- Staleness ------------------------------------------------------------

  scenario("Stale candidates are not sent");
  {
    const h = makeHarness(["react | lol"], {
      onInject: () => {},
    });
    h.say(CHANNEL, "watch this");
    // Chat moves on while the model is thinking.
    const claude = h.bot["claude"];
    const original = claude.generateComment.bind(claude);
    claude.generateComment = async (prompt) => {
      const reply = await original(prompt);
      for (let i = 0; i < 5; i += 1) h.say(`late${i}`, `something else ${i}`);
      return reply;
    };
    await h.turn();
    check("a candidate generated against stale context is dropped", h.state.injected.length === 0);
    const decisions = h.bot.getStatus().decisions;
    check(
      "the drop is reported as staleness",
      decisions.some((d) => /stale/.test(d.reason)),
      decisions.map((d) => d.reason).join("; "),
    );
  }

  // --- Cost shape -----------------------------------------------------------

  scenario("Model calls per tick");
  {
    // Genuinely unlike each other, not just differently numbered: "thing 1" and
    // "thing 2" are a near-text duplicate pair and would be dropped, which
    // would test dedup rather than the cost shape.
    const pool = [
      "observation | setup looks different",
      "react | w",
      "joke | mic sounds like a tin can",
      "react | nahhh",
      "observation | that plant is new",
      "react | lol",
      "hype | LETS GO",
      "observation | shirt goes hard",
      "react | fair",
      "joke | he forgot how to play",
      "react | 😭",
      "observation | lighting way better now",
    ];
    let n = 0;
    const h = makeHarness([() => pool[n++ % pool.length]]);
    h.say(CHANNEL, "hello");
    h.say("v1", "yo");
    let ticks = 0;
    for (let i = 0; i < 12; i += 1) {
      await h.turn();
      ticks += 1;
    }
    const status = h.bot.getStatus();
    check(
      "at most one model call per tick",
      status.modelCalls <= ticks,
      `${status.modelCalls} calls over ${ticks} ticks`,
    );
    check(
      "cost stays at roughly one model call per sent message",
      status.modelCalls <= status.sent + 2,
      `${status.modelCalls} calls for ${status.sent} sent`,
    );
    check(
      "every prompt carries the shared room state",
      h.state.prompts.every((p) => p.includes("Shared state of the room")),
    );
  }

  // --- Unit-level properties ------------------------------------------------

  scenario("Length distribution");
  {
    const persona = personaFor(3);
    const lengths = [];
    let seed = 1;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let i = 0; i < 4000; i += 1) lengths.push(sampleLength(persona, random, false));
    const sorted = [...lengths].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const shortShare = lengths.filter((l) => l <= 3).length / lengths.length;
    const longShare = lengths.filter((l) => l >= 8).length / lengths.length;
    check("median message is very short", median <= 3, `median ${median}`);
    check("most messages are three words or fewer", shortShare > 0.55, `${(shortShare * 100).toFixed(0)}%`);
    check("a long tail still exists", longShare > 0.03 && longShare < 0.25, `${(longShare * 100).toFixed(0)}%`);
  }

  scenario("Persona differentiation");
  {
    const descriptions = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((slot) => describePersona(personaFor(slot)));
    check("personas describe differently", new Set(descriptions).size >= 7, `${new Set(descriptions).size}/9 distinct`);
    const questionBias = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((s) => personaFor(s).questionBias);
    const spread = Math.max(...questionBias) - Math.min(...questionBias);
    check("question bias varies meaningfully between accounts", spread > 0.25, `spread ${spread.toFixed(2)}`);
    check("traits stay off the extremes", questionBias.every((q) => q > 0.05 && q < 0.95));
  }

  scenario("Room-level regressions");
  {
    const room = new Room(CHANNEL);
    room.ingest([{ author: "v1", text: "😭" }], new Set());
    const verdict = room.isDuplicate("🤣", "react");
    check("two different emoji are not treated as duplicates", verdict.duplicate === false);
    const same = room.isDuplicate("😭", "react");
    check("the same emoji is treated as a duplicate", same.duplicate === true);

    const counting = new Room(CHANNEL);
    counting.ingest(
      [
        { author: CHANNEL, text: "yo chat" },
        { author: "bot1", text: "w" },
      ],
      new Set(["bot1"]),
    );
    check(
      "the streamer counts as a person in chat",
      counting.activeChatters(5 * 60 * 1000) === 1,
      `got ${counting.activeChatters(5 * 60 * 1000)}`,
    );
    counting.ingest([{ author: "realviewer", text: "hi" }], new Set(["bot1"]));
    check(
      "viewers count alongside the streamer",
      counting.activeChatters(5 * 60 * 1000) === 2,
      `got ${counting.activeChatters(5 * 60 * 1000)}`,
    );
    check(
      "our own accounts never count",
      !counting.verbatim(10).some((l) => l.startsWith("bot1")) ||
        counting.activeChatters(5 * 60 * 1000) === 2,
    );

    // What the room is actually reacting to has to be separable from what our
    // own accounts have been saying, or the chatter talks over the one person
    // in the room whose word is final.
    const real = new Room(CHANNEL);
    real.ingest(
      [
        { author: "bot1", text: "the dj carries every time" },
        { author: CHANNEL, text: "no music is being played bru fym" },
        { author: "bot2", text: "facts tbh" },
      ],
      new Set(["bot1", "bot2"]),
    );
    const latest = real.latestRealLine();
    check(
      "the newest line from a real person is found past our own",
      latest !== null && latest.text === "no music is being played bru fym",
      latest === null ? "none" : latest.text,
    );
    check("and it is known to be the streamer", latest?.streamer === true);
    check(
      "our own accounts are not offered as real people",
      !real.realLines(10).some((line) => line.startsWith("bot")),
      real.realLines(10).join(" | "),
    );
    check(
      "the digest names the real lines separately",
      real.digest().includes("what real people in chat just said"),
    );

    const badged = new Room("some-other-channel");
    badged.ingest([{ author: "FireMkr", text: "L creeper", isBroadcaster: true }], new Set());
    check(
      "a broadcaster badge identifies the streamer even when the name does not match",
      badged.latestRealLine()?.streamer === true,
    );

    check("questions are detected without a question mark", isQuestion("worth it or nah"));
    check("statements are not read as questions", !isQuestion("that mic is rough"));

    const parsed = parseReply("ask_streamer | worth it or nah");
    check("intent parses off the reply", parsed.intent === "ask_streamer" && parsed.message === "worth it or nah");
    const noIntent = parseReply("just a message with a | pipe in it");
    check("a stray pipe does not eat the message", noIntent.message === "just a message with a | pipe in it");
  }

  scenario("Knowledge base");
  {
    const kb = new KnowledgeBase();
    const vocabulary = kb.getVocabulary();
    check("vocabulary tiers load", vocabulary.excluded.length > 10 && vocabulary.preferred.length > 10);
    check("KEKW is excluded", vocabulary.excluded.some((t) => t.toLowerCase() === "kekw"));
    check("the brief carries the vocabulary block", /vocabulary for this community/i.test(kb.getBrief()));
    check("the compiled system block is a fraction of the old one", kb.getBrief().length < 16_000, `${kb.getBrief().length} chars`);
    check("lexicon entries are parsed for retrieval", kb.getStatus().lexiconEntries >= 25, `${kb.getStatus().lexiconEntries}`);
    const hints = kb.relevant(["reflex", "spike", "laughter"], ["viewer: LMAOOO"]);
    check("retrieval returns a small relevant subset", hints.length > 0 && hints.length <= 5, hints.join(" | "));
    check("retrieval never offers an excluded term", !hints.some((h) => /kekw|omegalul|💀/i.test(h)));
    const avoided = kb.relevant(["reflex", "spike", "laughter", "avoid:lol"], ["viewer: lol"]);
    check("a term this persona used recently is not offered again", !avoided.some((h) => /^`lol`|\/ `lol`/i.test(h)), avoided.join(" | "));
    const gutted = kb.sanitise("KEKW");
    check("a message that was only an excluded term is rejected", gutted.text === "");
  }

  scenario("Provider routing");
  {
    const calls = [];
    const direct = {
      generateComment: async () => { calls.push("direct"); return "from direct"; },
      isRateLimited: () => false,
    };
    const makeBridge = (result) => ({
      kind: "bridge",
      generate: async () => { calls.push("bridge"); return result; },
      isRateLimited: () => false,
    });
    const makeStore = (over = {}) => ({
      claudeProvider: "direct",
      bridgeFallbackToDirect: false,
      bridgeAutoStart: false,
      bridgeUsage: {},
      setBridgeUsage() {},
      setClaudeProvider(kind) { this.claudeProvider = kind; },
      ...over,
    });

    calls.length = 0;
    const directStore = makeStore();
    const viaDirect = new ProviderManager(
      direct,
      makeBridge({ ok: true, text: "from bridge", latencyMs: 5 }),
      directStore,
      () => {},
    );
    const directText = await viaDirect.generateComment("hi");
    check("direct mode uses the direct provider", directText === "from direct" && calls.join() === "direct", calls.join());

    calls.length = 0;
    const bridgeStore = makeStore({ claudeProvider: "bridge" });
    const viaBridge = new ProviderManager(
      direct,
      makeBridge({ ok: true, text: "from bridge", latencyMs: 5, usage: { inputTokens: 11, outputTokens: 3, exact: true } }),
      bridgeStore,
      () => {},
    );
    const bridgeText = await viaBridge.generateComment("hi");
    check("bridge mode uses the bridge", bridgeText === "from bridge" && calls.join() === "bridge", calls.join());
    const usage = viaBridge.getBridgeUsage();
    check("exact token counts are recorded from the bridge", usage.inputTokens === 11 && usage.outputTokens === 3 && usage.exact === true);
    check("latency is tracked", usage.averageLatencyMs === 5);

    calls.length = 0;
    const noFallback = new ProviderManager(
      direct,
      makeBridge({ ok: false, error: "not_authenticated", message: "signed out", latencyMs: 2 }),
      makeStore({ claudeProvider: "bridge" }),
      () => {},
    );
    const failed = await noFallback.generateComment("hi");
    check(
      "a failing bridge never silently falls back by default",
      failed === null && calls.join() === "bridge",
      calls.join(),
    );
    check("the failure is counted", noFallback.getBridgeUsage().failures === 1);

    calls.length = 0;
    const withFallback = new ProviderManager(
      direct,
      makeBridge({ ok: false, error: "timeout", message: "slow", latencyMs: 2 }),
      makeStore({ claudeProvider: "bridge", bridgeFallbackToDirect: true }),
      () => {},
    );
    const fellBack = await withFallback.generateComment("hi");
    check(
      "fallback runs only when explicitly enabled",
      fellBack === "from direct" && calls.join() === "bridge,direct",
      calls.join(),
    );

    const limited = new ProviderManager(
      direct,
      { kind: "bridge", generate: async () => ({ ok: true, latencyMs: 1 }), isRateLimited: () => true },
      makeStore({ claudeProvider: "bridge" }),
      () => {},
    );
    check("rate limiting reflects the selected provider only", limited.isRateLimited() === true);
  }

  // --- summary --------------------------------------------------------------

  console.log("\n" + "-".repeat(60));
  if (failures.length === 0) {
    console.log(`${passed} checks passed.`);
  } else {
    console.log(`${passed} passed, ${failures.length} FAILED:`);
    for (const failure of failures) console.log("  - " + failure);
    process.exitCode = 1;
  }
})();
