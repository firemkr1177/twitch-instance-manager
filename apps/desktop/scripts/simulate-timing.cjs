/**
 * Timing simulation for auto mode, on a virtual clock.
 *
 * Runs simulated minutes of firemkr playing Minecraft in a fraction of a
 * second, with realistic Claude and Twitch latencies, and checks two things:
 *
 *  1. In a room where real people keep talking, the configured interval is
 *     what actually lands in chat (never faster than the minimum, typically
 *     inside the range).
 *  2. In a room where nobody is talking, the interval is *not* what lands in
 *     chat: opportunity-first scheduling holds instead of inventing
 *     conversation, and only breaks a long silence now and then.
 *
 *   node apps/desktop/scripts/simulate-timing.cjs
 */

const Module = require("module");
const path = require("node:path");

// --- virtual clock ----------------------------------------------------------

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
// The transcript tail uses setInterval; it is never attached here, but the
// stream module must still load.
global.setInterval = () => ({ unref() {} });
global.clearInterval = () => {};
Date.now = () => vnow;

let rngSeed = 20260906;
Math.random = () => {
  rngSeed = (rngSeed * 1103515245 + 12345) % 2147483648;
  return rngSeed / 2147483648;
};

const drain = async () => {
  for (let i = 0; i < 200; i += 1) await Promise.resolve();
};
const vsleep = (ms) => new Promise((resolve) => global.setTimeout(resolve, ms));

async function runUntil(endAt) {
  let guard = 0;
  while (vnow < endAt && guard++ < 400_000) {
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
const { BotManager } = require(path.join(dist, "bot.js"));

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

// --- the stream -------------------------------------------------------------

const CHANNEL = "firemkr";

/** firemkr talking through a Minecraft session: a line every ~20s. */
const STREAMER_LINES = [
  "yo we live", "minecraft today", "im going mining", "bro a creeper", "chat where do i even find diamonds",
  "ok im lost", "found a village lets go", "the villagers are staring at me", "im gonna build a house",
  "this house is ugly ngl", "ok diamonds time", "wait is that lava", "nah im good", "one more cave",
  "my pickaxe broke", "ok crafting", "who put a zombie there", "bed time", "morning already",
  "im so bad at this", "ok for real diamonds now", "THERE", "got one", "two more", "ok house time again",
  "the roof is wrong", "whatever", "chat is this good", "ok im done", "gg",
];

/** Three genuine viewers, a line every ~12s between them. */
const VIEWER_LINES = [
  ["realviewer1", "minecraft W"], ["realviewer2", "dig down"], ["realviewer3", "lol"],
  ["realviewer1", "y level 11"], ["realviewer2", "watch out"], ["realviewer3", "torches"],
  ["realviewer1", "lmao"], ["realviewer2", "build a dirt hut"], ["realviewer3", "nice"],
  ["realviewer1", "he walked past iron"], ["realviewer2", "rip"], ["realviewer3", "creeper behind you"],
  ["realviewer1", "W"], ["realviewer2", "nooo"], ["realviewer3", "that took forever"],
  ["realviewer1", "roof looks fine"], ["realviewer2", "no it doesnt"], ["realviewer3", "😭"],
];

/**
 * Plausible replies, varied enough that dedup does not measure the fixture.
 * Plain text: the model is no longer asked for a label.
 */
const POOL = [
  "y level too high", "oh no", "he built a dirt tower again", "zero sense of direction", "CAVE",
  "thats a ravine", "ayo", "true", "speedrunning starvation", "inventory is a disaster", "help",
  "pickaxe about to break", "GOLD", "mobs spawning behind him", "omg", "architecture degree revoked",
  "he walked past iron", "pain", "cant even swim", "NETHER TIME", "hunger bar is empty", "uh oh",
  "creeper insurance claim", "torches would help", "sheesh", "scared of a zombie", "FINALLY",
  "boat physics are cruel", "lmao", "villager trading scam", "thats not obsidian", "wow",
  "worse than my nephew", "LAVA POOL", "he lost the chest", "rip", "needs a map badly",
  "bed would fix this", "crazy", "fell off the ladder again", "he mining like its 2011", "w",
  "that house is a war crime", "nahhh", "DIAMONDS", "creeper was silent", "lol", "worst miner alive",
  "villagers judging him", "😭", "torches?", "dirt hut era", "fair", "thats lava", "LETS GOOO", "yeah",
  "he forgot how to craft", "y level is wrong", "bruh", "speedrun any% dying", "ok", "hmm", "no way",
  "the roof", "again", "nah", "W", "so close", "L", "wait what", "lmaooo", "nice one", "ggs",
];

function buildHarness({ slots, minInterval, maxInterval, latency, replies = POOL, perAccountIntervals = false, minChatters = 1 }) {
  const chat = [];
  const sends = [];
  let replyIndex = 0;

  const views = {
    // The app reads the last thirty DOM lines; the fixture does the same.
    readChat: async () => chat.slice(-30).map((line) => ({ ...line })),
    sendGate: async () => ({ ready: true }),
    injectMessage: async (slot, text) => {
      await vsleep(900);
      chat.push({ author: `bot${slot}`, text });
      sends.push({ at: vnow, slot, text });
      return { sent: true };
    },
  };

  const store = { channel: CHANNEL, slots, minChatters, minInterval, maxInterval, autoModeEnabled: true, perAccountIntervals };

  const claude = {
    isRateLimited: () => false,
    generateComment: async () => {
      await vsleep(typeof latency === "function" ? latency() : latency);
      const reply = replies[replyIndex % replies.length];
      replyIndex += 1;
      return reply;
    },
  };

  const bot = new BotManager(views, store, claude, () => {});
  bot.setAccounts(slots.map((slot) => ({ slot, login: `bot${slot}` })));
  return { bot, chat, sends, store };
}

/** A steady room: someone real says something every few seconds. */
function scheduleSteadyStream(chat, durationMs) {
  let t = 0;
  let s = 0;
  while (t < durationMs) {
    const text = STREAMER_LINES[s % STREAMER_LINES.length];
    const line = s >= STREAMER_LINES.length ? `${text} ${Math.floor(s / STREAMER_LINES.length)}` : text;
    global.setTimeout(() => chat.push({ author: CHANNEL, text: line }), t);
    s += 1;
    t += 20_000;
  }
  t = 6_000;
  let v = 0;
  while (t < durationMs) {
    const [author, text] = VIEWER_LINES[v % VIEWER_LINES.length];
    const line = v >= VIEWER_LINES.length ? `${text} ${Math.floor(v / VIEWER_LINES.length)}` : text;
    global.setTimeout(() => chat.push({ author, text: line }), t);
    v += 1;
    t += 12_000;
  }
}

/** A quiet room: the streamer types twice and then nobody says anything. */
function scheduleQuietStream(chat) {
  global.setTimeout(() => chat.push({ author: CHANNEL, text: "yo we live" }), 0);
  global.setTimeout(() => chat.push({ author: CHANNEL, text: "minecraft" }), 30_000);
}

const gapsOf = (sends) => sends.slice(1).map((send, i) => (send.at - sends[i].at) / 1000);

const summarise = (gaps) => {
  const sorted = [...gaps].sort((a, b) => a - b);
  const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
  return {
    min: sorted[0] ?? 0,
    max: sorted[sorted.length - 1] ?? 0,
    mean,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
  };
};

// --- scenarios --------------------------------------------------------------

(async () => {
  console.log("\n1. Steady room — 6 accounts, interval 6–12s, fixed 3s latency");
  {
    const h = buildHarness({ slots: [1, 2, 3, 4, 5, 6], minInterval: 6, maxInterval: 12, latency: 3000 });
    scheduleSteadyStream(h.chat, 600_000);
    h.bot.start();
    await runUntil(vnow + 600_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    const status = h.bot.getStatus();
    console.log(
      `     ${h.sends.length} messages | gaps min ${stats.min.toFixed(1)}s median ${stats.median.toFixed(1)}s mean ${stats.mean.toFixed(1)}s max ${stats.max.toFixed(1)}s`,
    );
    check("messages were actually sent", h.sends.length > 20, `${h.sends.length} in 10 min`);
    check("median gap sits inside the configured range", stats.median >= 6 && stats.median <= 12, `${stats.median.toFixed(1)}s in [6, 12]`);
    check("no gap is shorter than the minimum, bursts aside", stats.min >= 6 - 0.6 || h.sends.length < 5, `shortest ${stats.min.toFixed(1)}s`);
    check("95% of gaps land near or under the maximum", stats.p95 <= 12 + 6, `p95 ${stats.p95.toFixed(1)}s, worst ${stats.max.toFixed(1)}s`);
    const used = new Set(h.sends.map((s) => s.slot));
    check("every signed-in account is used", used.size === 6, `${used.size}/6 — ${[...used].sort().join(", ")}`);
    const perSlot = [...used].map((slot) => h.sends.filter((s) => s.slot === slot).length);
    check("no account dominates", Math.max(...perSlot) <= Math.min(...perSlot) * 3.5, `spread ${Math.min(...perSlot)}–${Math.max(...perSlot)}`);
    const tooSoon = h.sends.filter((send, i) =>
      h.sends.slice(0, i).some((earlier) => earlier.text === send.text && send.at - earlier.at < 120_000),
    );
    check("nothing was repeated inside the dedup window", tooSoon.length === 0, tooSoon.map((s) => s.text).join(", "));
    check("no excluded vocabulary", !h.sends.some((s) => /kekw|💀/i.test(s.text)));
    check("cost stayed at roughly one model call per message", status.modelCalls / Math.max(1, status.sent) < 1.6, `${status.modelCalls} calls for ${status.sent} sent`);
    const realised = status.realised;
    check("realised distribution is measured on sent messages", realised && realised.session.sample === h.sends.length, `${realised?.session.sample} measured`);
    console.log(
      `     realised: 1w ${realised.session.oneWord}% <=3 ${realised.session.leThree}% >=8 ${realised.session.geEight}% caps ${realised.session.caps}% lower ${realised.session.lower}% q ${realised.session.question}% emoji ${realised.session.emoji}%`,
    );
    console.log(`     cost: ${realised.cost.callsPerSent} calls/sent, ${realised.cost.inputTokensPerSent} input tok/sent, p50 ${realised.cost.latencyP50Ms}ms p95 ${realised.cost.latencyP95Ms}ms, silence ${realised.cost.silence}, dropped ${realised.cost.dropped} (stale ${realised.cost.stale}, dup ${realised.cost.duplicates})`);
  }

  console.log("\n2. Steady room, variable 1.5–7s generation latency");
  {
    let seed = 7;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const h = buildHarness({ slots: [1, 2, 3, 4, 5, 6], minInterval: 6, maxInterval: 12, latency: () => 1500 + rand() * 5500 });
    scheduleSteadyStream(h.chat, 600_000);
    h.bot.start();
    await runUntil(vnow + 600_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    console.log(`     ${h.sends.length} messages | gaps min ${stats.min.toFixed(1)}s median ${stats.median.toFixed(1)}s max ${stats.max.toFixed(1)}s`);
    check("median gap still inside the configured range", stats.median >= 6 && stats.median <= 12, `${stats.median.toFixed(1)}s`);
    const latencySpread = 5.5;
    check("latency jitter leaves 95% of gaps within one call's spread of the maximum", stats.p95 <= 12 + latencySpread + 0.5, `p95 ${stats.p95.toFixed(1)}s vs bound ${(12 + latencySpread + 0.5).toFixed(1)}s`);
  }

  console.log("\n3. Steady room, only 2 accounts signed in, interval 6–12s");
  {
    const h = buildHarness({ slots: [1, 2], minInterval: 6, maxInterval: 12, latency: 3000 });
    scheduleSteadyStream(h.chat, 600_000);
    h.bot.start();
    await runUntil(vnow + 600_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    console.log(`     ${h.sends.length} messages | gaps median ${stats.median.toFixed(1)}s max ${stats.max.toFixed(1)}s`);
    check("two accounts still hit the configured interval", stats.median >= 6 && stats.median <= 12, `${stats.median.toFixed(1)}s`);
    check("both accounts are used", new Set(h.sends.map((s) => s.slot)).size === 2);
  }

  console.log("\n4. Steady room, tight interval 2–4s, 4 accounts");
  {
    const h = buildHarness({ slots: [1, 2, 3, 4], minInterval: 2, maxInterval: 4, latency: 800 });
    scheduleSteadyStream(h.chat, 300_000);
    h.bot.start();
    await runUntil(vnow + 300_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    console.log(`     ${h.sends.length} messages | gaps min ${stats.min.toFixed(1)}s median ${stats.median.toFixed(1)}s`);
    check("a sub-tick interval is honoured", stats.median >= 2 && stats.median <= 4.5, `${stats.median.toFixed(1)}s in [2, 4]`);
  }

  console.log("\n5. Steady room, wide interval 30–60s, 6 accounts");
  {
    const h = buildHarness({ slots: [1, 2, 3, 4, 5, 6], minInterval: 30, maxInterval: 60, latency: 3000 });
    scheduleSteadyStream(h.chat, 900_000);
    h.bot.start();
    await runUntil(vnow + 900_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    console.log(`     ${h.sends.length} messages | gaps min ${stats.min.toFixed(1)}s median ${stats.median.toFixed(1)}s max ${stats.max.toFixed(1)}s`);
    check("a wide interval is respected rather than ignored", stats.median >= 30 && stats.median <= 62, `${stats.median.toFixed(1)}s`);
    // A spike may buy one reflex before the interval; anything more than the
    // occasional burst means the minimum is being ignored.
    const early = gapsOf(h.sends).filter((g) => g < 30 - 0.6).length;
    check("faster than the minimum only for the occasional burst", early <= 2, `${early} early gaps, shortest ${stats.min.toFixed(1)}s`);
  }

  console.log("\n6. Quiet room — the streamer types twice, then silence, interval 6–12s");
  {
    const h = buildHarness({ slots: [1, 2, 3], minInterval: 6, maxInterval: 12, latency: 2000 });
    scheduleQuietStream(h.chat);
    h.bot.start();
    await runUntil(vnow + 240_000);
    h.bot.stop();
    const status = h.bot.getStatus();
    const intervalsAvailable = 240 / 9;
    console.log(`     ${h.sends.length} messages in 4 min (${Math.round(intervalsAvailable)} intervals available)`);
    check("the streamer alone satisfies the minimum", h.sends.length >= 2, `${h.sends.length} sent, hold: ${status.holdReason ?? "none"}`);
    check("the streamer is named in the count", status.activeChatterNames.includes(CHANNEL));
    check("a dead room is not filled at interval rate", h.sends.length <= intervalsAvailable / 2, `${h.sends.length} vs ${Math.round(intervalsAvailable)} intervals`);
    check("but a long silence is broken now and then", h.sends.length >= 3, `${h.sends.length} sent`);
    const reasons = status.decisions.map((d) => d.reason).join(" | ");
    check("the hold names its reason", /nothing new|nothing to contribute/.test(reasons), reasons.slice(0, 100));
  }

  console.log("\n7. Steady room, per-account timers — 6 accounts, each 6–12s");
  {
    const h = buildHarness({ slots: [1, 2, 3, 4, 5, 6], minInterval: 6, maxInterval: 12, latency: 3000, perAccountIntervals: true });
    scheduleSteadyStream(h.chat, 300_000);
    h.bot.start();
    await runUntil(vnow + 300_000);
    h.bot.stop();
    const perSlot = new Map();
    for (const send of h.sends) {
      if (!perSlot.has(send.slot)) perSlot.set(send.slot, []);
      perSlot.get(send.slot).push(send.at);
    }
    const ownGaps = [];
    for (const times of perSlot.values()) {
      for (let i = 1; i < times.length; i += 1) ownGaps.push((times[i] - times[i - 1]) / 1000);
    }
    const own = summarise(ownGaps);
    const room = summarise(gapsOf(h.sends));
    console.log(`     ${h.sends.length} messages | own-gap median ${own.median.toFixed(1)}s min ${own.min.toFixed(1)}s | room gap median ${room.median.toFixed(1)}s`);
    check("every account got a turn", perSlot.size === 6, `${perSlot.size} of 6 spoke`);
    check("no account talks to itself faster than the minimum", own.min >= 6 - 1, `shortest own gap ${own.min.toFixed(1)}s`);
    check("the room moves faster than one account does", room.median < own.median, `room ${room.median.toFixed(1)}s vs own ${own.median.toFixed(1)}s`);
    // Generation is serialised through the room, with a spike allowing one
    // extra reflex turn: never three generations in flight, so never three
    // sends inside one generation-plus-send window.
    const sorted = [...h.sends].sort((a, b) => a.at - b.at);
    const triples = sorted.filter((s, i) => i >= 2 && s.at - sorted[i - 2].at < 3900).length;
    check("never more than two generations overlap", triples === 0, `${triples} triples inside 3.9s`);
  }

  // A fleet on a small channel is nearly 100% of chat by definition. Holding
  // for that reason on every turn is how auto mode used to stop for good:
  // 0.30 base - 0.10 share = 0.20, under the 0.25 threshold, for ever.
  console.log("\n8. Fleet-dominated quiet room - 9 accounts, 1-2s, no chatter minimum");
  {
    const h = buildHarness({
      slots: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      minInterval: 1,
      maxInterval: 2,
      latency: 1700,
      perAccountIntervals: true,
      minChatters: 0,
    });
    global.setTimeout(() => h.chat.push({ author: CHANNEL, text: "yooo" }), 0);
    global.setTimeout(() => h.chat.push({ author: CHANNEL, text: "wtw" }), 26_000);
    h.bot.start();
    await runUntil(vnow + 600_000);
    h.bot.stop();
    const stats = summarise(gapsOf(h.sends));
    const used = new Set(h.sends.map((s) => s.slot));
    console.log(`     ${h.sends.length} messages in 10 min | gaps median ${stats.median.toFixed(1)}s max ${stats.max.toFixed(1)}s`);
    check("being most of the room never silences it", stats.max < 60, `longest gap ${stats.max.toFixed(1)}s`);
    check("the room keeps talking after the streamer stops", h.sends.length > 40, `${h.sends.length} in 10 min`);
    check("every account is used", used.size === 9, `${used.size}/9`);
  }

  console.log("\n" + "-".repeat(64));
  if (failures.length === 0) {
    console.log(`${passed} timing checks passed.`);
  } else {
    console.log(`${passed} passed, ${failures.length} FAILED:`);
    for (const failure of failures) console.log("  - " + failure);
    process.exitCode = 1;
  }
  realSetTimeout(() => process.exit(process.exitCode ?? 0), 10);
})();
