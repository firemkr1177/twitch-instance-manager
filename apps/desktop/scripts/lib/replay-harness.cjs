/**
 * Replay harness: drives the real `dist/` pipeline against a recorded session
 * with a fake Twitch and either a fake model or the real bridge worker.
 *
 * Two clocks. `virtual` overrides Date.now/setTimeout so an 80-minute
 * recording replays in seconds with modelled latency; `real` leaves the clock
 * alone so the real model's latency is the real thing. The pipeline code is
 * identical in both.
 *
 * `tickMs` is the harness's resolution, not the app's cadence: BotManager
 * applies its own floor to each of its three loops, so a 20 ms tick gives the
 * send clock 20 ms of resolution while the room loop still polls at its own
 * 250 ms. Measuring a 1-2 s cadence on a 250 ms grid quantises every gap to a
 * quarter second, which is the tick showing up in the measurement rather than
 * the scheduler.
 *
 * Only real chat is replayed. Lines the old bot posted (`role: "us"`) are
 * dropped: they belong to the architecture being replaced, and replaying them
 * as viewers would let the new bot react to its own predecessor.
 */

const Module = require("module");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

// --- electron stub --------------------------------------------------------------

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

const dist = path.join(__dirname, "..", "..", "dist", "main");
const { BotManager, BUFFER_POLICY, EPOCH_POLICY } = require(path.join(dist, "bot.js"));
const { KnowledgeBase } = require(path.join(dist, "knowledge.js"));

// --- clock ----------------------------------------------------------------------

const realNow = Date.now;
const realSetTimeout = global.setTimeout;
const realClearTimeout = global.clearTimeout;
const realSetInterval = global.setInterval;
const realClearInterval = global.clearInterval;

function installVirtualClock(startAt) {
  const clock = { now: startAt, timers: [], nextId: 1 };
  Date.now = () => clock.now;
  global.setTimeout = (fn, ms = 0, ...args) => {
    const timer = { id: clock.nextId++, at: clock.now + Math.max(0, ms), fn, args };
    clock.timers.push(timer);
    return timer.id;
  };
  global.clearTimeout = (id) => {
    clock.timers = clock.timers.filter((t) => t.id !== id);
  };
  global.setInterval = () => ({ unref() {} });
  global.clearInterval = () => {};
  clock.fireDue = () => {
    let fired = 0;
    for (;;) {
      clock.timers.sort((a, b) => a.at - b.at);
      const next = clock.timers[0];
      if (!next || next.at > clock.now) break;
      clock.timers.shift();
      try {
        next.fn(...next.args);
      } catch (err) {
        console.error("timer threw:", err);
      }
      fired += 1;
    }
    return fired;
  };
  clock.restore = () => {
    Date.now = realNow;
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  };
  return clock;
}

const drain = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve();
};

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

// --- recordings ----------------------------------------------------------------

function loadRecording(file, { startMinute = 0, minutes = Infinity } = {}) {
  const events = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const chat = events.filter((e) => e.kind === "chat" && e.role !== "us");
  const first = chat[0]?.t ?? events[0]?.t ?? Date.now();
  const from = first + startMinute * 60_000;
  const to = from + minutes * 60_000;
  const lines = chat
    .filter((e) => e.t >= from && e.t < to)
    .map((e, index) => ({
      id: e.id ?? `r${index}`,
      at: e.t,
      author: e.author,
      login: (e.login ?? e.author).toLowerCase(),
      text: e.text,
      isBroadcaster: e.role === "streamer",
      identity: "twitch",
      emotes: e.emotes,
    }));
  const meta = events.find((e) => e.kind === "meta") ?? null;
  const channel = path.basename(file).split("-")[0];
  return { channel, lines, meta, from, to: Math.min(to, chat[chat.length - 1]?.t ?? to) };
}

// --- fake Twitch -----------------------------------------------------------------

function makeFakeViews({ recording, logins, random, echoDelayMs = 350, sendMs = () => 300 + random() * 500, failRate = 0, glueRate = 0, meta }) {
  const dom = [];
  let released = 0;
  const sends = [];
  const views = {
    releaseUntil(now) {
      while (released < recording.lines.length && recording.lines[released].at <= now) {
        dom.push({ ...recording.lines[released], isHistorical: false });
        released += 1;
      }
    },
    readChat: async (limit) => {
      const now = Date.now();
      return dom.filter((row) => row.at <= now).slice(-limit).map((row) => ({ ...row }));
    },
    sendGate: async () => ({ ready: true }),
    injectMessage: async (slot, message) => {
      const startedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, sendMs()));
      if (random() < failRate) {
        sends.push({ slot, text: message, at: Date.now(), ok: false });
        return { sent: false, reason: "the chat box would not take the text" };
      }
      const login = logins[slot - 1] ?? `slot${slot}`;
      const glued = random() < glueRate;
      const text = glued ? `hey wh${message}` : message;
      dom.push({ id: `o${sends.length}`, at: Date.now() + echoDelayMs, author: login, login, text, isBroadcaster: false, identity: "twitch" });
      sends.push({ slot, login, text: message, at: Date.now(), ok: true, startedAt, glued });
      return { sent: true, shown: true };
    },
    readStreamMeta: async () => (meta ? { title: meta.title ?? null, category: meta.category ?? null, live: meta.live ?? true, viewers: null } : null),
    resetComposer: () => {},
    sends,
    dom,
  };
  return views;
}

// --- fake model --------------------------------------------------------------------

const SONNET = { input: 3 / 1e6, cacheWrite: 3.75 / 1e6, cacheRead: 0.3 / 1e6, output: 15 / 1e6 };

const REFLEX = ["W", "LOL", "nah", "yooo", "LMAO", "WW", "what", "no way", "lmaooo", "bro", "WHAT", "nahhh", "ayo", "yes", "no", "oh", "wait", "huh", "ok", "damn", "sheesh", "lol", "L", "gg", "fax", "bye", "hello", "yo", "lets go", "not him"];
const SUBJECTS = ["he", "she", "chat", "the mic", "the cam", "that guy", "the stream", "this room", "the timer", "his hat", "the raid", "the music", "the lighting", "the sticker", "the couch", "that laugh", "the game", "the mods", "her voice", "the door"];
const VERBS = ["really did that", "is wild today", "knew the whole time", "looks different", "sounds off", "keeps going", "is not ready", "just froze", "came back", "is cooked lol", "moved again", "said it twice", "is on one", "is trying", "got quiet", "went crazy", "is late", "is loud", "is new", "is funny"];
const ENDINGS = ["", " lol", " tbh", " rn", " fr", " ngl", " again", " tho", " today", " for real"];
const QUESTIONS = ["what game after this", "how long is stream today", "who is on cam later", "is this the new setup", "when is the collab", "where is the dog", "did he sleep", "what happened to the mic", "who raided", "is that the same shirt"];

function styled(text, line, random) {
  let out = text;
  if (/ALL CAPS/.test(line)) out = out.toUpperCase();
  else if (/lowercase/.test(line)) out = out.toLowerCase();
  if (/one stretched vowel ok/.test(line) && random() < 0.6) out = out.replace(/([aeiou])(?=[^aeiou]*$)/i, (v) => v + v + v);
  // A model that reaches past the keys it was given is exactly what the local
  // allowlist exists to catch, so this one does it a third of the time.
  if (/one trailing emoji ok/.test(line) && random() < 0.7) out += random() < 0.33 ? " 👿" : " 😭";
  if (/cluster of one emoji/.test(line)) out += " 😂😂😂";
  if (/only the emote (\S+)/.test(line)) out = RegExp.$1;
  return out;
}

function fakeReply(user, random) {
  const plans = [...user.matchAll(/^(p[0-9a-z]+) · as (\S+) · (.*)$/gm)].map((m) => ({ planId: m[1], login: m[2], line: m[3] }));
  const pick = (pool) => pool[Math.floor(random() * pool.length)];
  const candidates = plans.map(({ planId, line }) => {
    let text;
    const compose = () => `${pick(SUBJECTS)} ${pick(VERBS)}${pick(ENDINGS)}`;
    if (/^reflex/.test(line) || /pile-on/.test(line)) text = /echo "([^"]+)"/.test(line) && random() < 0.7 ? RegExp.$1 : pick(REFLEX);
    else if (/^reply to (\S+): "([^"]*)"/.test(line)) {
      const quoted = RegExp.$2.split(/\s+/).slice(0, 2).join(" ");
      text = pick([`${quoted} for real`, `nah ${quoted}`, `${quoted} same`, `${pick(SUBJECTS)} agrees`, `${quoted} lol`, `you right about ${quoted}`, `${quoted}${pick(ENDINGS)}`]);
    } else if (/^react/.test(line)) text = random() < 0.4 ? pick(REFLEX) : compose();
    else if (/^notice/.test(line)) text = compose();
    else if (/question/.test(line)) text = pick(QUESTIONS);
    else text = random() < 0.5 ? compose() : pick(["same", "true", "fair", "yeah", "we good", "still here", "ok ok", "im tired", "makes sense", "just got here"]);
    if (/one word/.test(line)) text = text.split(/\s+/)[0];
    else if (/^(\d) words/.test(line)) text = text.split(/\s+/).slice(0, Number(RegExp.$1)).join(" ");
    return { planId, text: styled(text, line, random) };
  });
  return { plans: plans.length, text: JSON.stringify({ candidates }) };
}

function makeFakeProvider({ random, medianMs = 1500, sigma = 0.36, systemTokens = 1200 }) {
  let context = 0;
  let turns = 0;
  const calls = [];
  const provider = {
    calls,
    supportsSessions: () => true,
    isRateLimited: () => false,
    holdReason: () => null,
    generateBatch: async (request) => {
      const startedAt = Date.now();
      const latency = Math.round(medianMs * Math.exp(sigma * gaussian(random)));
      await new Promise((resolve) => setTimeout(resolve, latency));
      if (request.resetBefore || turns === 0) {
        context = systemTokens;
        turns = 0;
      }
      const userTokens = Math.ceil(request.user.length / 4);
      const reply = fakeReply(request.user, random);
      const outputTokens = Math.ceil(reply.text.length / 4);
      const cacheRead = context;
      const cacheWrite = userTokens + outputTokens;
      context += cacheWrite;
      turns += 1;
      const tokens = {
        input: 2,
        cacheWrite,
        cacheRead,
        output: outputTokens,
        costUsd: 2 * SONNET.input + cacheWrite * SONNET.cacheWrite + cacheRead * SONNET.cacheRead + outputTokens * SONNET.output,
        exact: true,
      };
      calls.push({ at: startedAt, latency, plans: reply.plans, tokens, snapshot: request.resetBefore });
      return {
        ok: true,
        text: reply.text,
        latencyMs: latency,
        tokens,
        session: { persistent: true, sessionId: "fake", turnsInSession: turns, contextTokens: context },
      };
    },
  };
  return provider;
}

function gaussian(random) {
  let u = 0;
  let v = 0;
  while (u === 0) u = random();
  while (v === 0) v = random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// --- real bridge worker as a provider -----------------------------------------------

async function makeBridgeProvider({ system, model = "sonnet", effort = null, lean = false, log = () => {} }) {
  const { ClaudeWorker } = await import(pathToFileURL(path.join(__dirname, "..", "..", "bridge", "worker.mjs")).href);
  const worker = new ClaudeWorker({
    bin: "claude",
    model,
    systemPrompt: system,
    requestTimeoutMs: 60_000,
    idleRecycleMs: 0,
    effort,
    leanSystemPrompt: lean,
    onLog: (line) => log(`[worker] ${line}`),
  });
  const started = await worker.start();
  if (!started) throw new Error("worker did not start: " + JSON.stringify(worker.fatal));
  const calls = [];
  return {
    worker,
    calls,
    supportsSessions: () => true,
    isRateLimited: () => false,
    holdReason: () => null,
    generateBatch: async (request) => {
      const startedAt = Date.now();
      const result = await worker.submit(request.user, { keepConversation: request.keepConversation, resetBefore: request.resetBefore });
      const usage = result.usage ?? {};
      const tokens = {
        input: usage.inputTokens ?? 0,
        cacheWrite: usage.cacheCreationTokens ?? 0,
        cacheRead: usage.cacheReadTokens ?? 0,
        output: usage.outputTokens ?? 0,
        costUsd: usage.costUsd ?? null,
        exact: true,
      };
      calls.push({ at: startedAt, latency: Date.now() - startedAt, ok: result.ok, tokens, text: result.text ?? null, prompt: request.user, snapshot: request.resetBefore, model: result.model ?? null });
      return {
        ok: result.ok === true,
        text: result.ok ? result.text : null,
        error: result.code,
        message: result.message,
        latencyMs: Date.now() - startedAt,
        tokens,
        session: { persistent: true, sessionId: result.sessionId ?? null, turnsInSession: result.turnsInSession ?? null, contextTokens: result.contextTokens ?? null },
      };
    },
    stop: () => worker.stop("bench done"),
  };
}

// --- the run ---------------------------------------------------------------------------

/**
 * Replays `recording` through a fresh BotManager.
 *
 * @param options.clock     "virtual" or "real"
 * @param options.provider  a BatchSource (fake or bridge)
 * @param options.views     fake views from makeFakeViews
 */
async function runReplay({ recording, provider, views, logins, mode = "adaptive", min = 1, max = 2, minChatters = 1, clock = "virtual", onTick = () => {}, tickMs = 250, log = () => {} }) {
  const store = {
    channel: recording.channel,
    slots: logins.map((_, i) => i + 1),
    minChatters,
    minInterval: min,
    maxInterval: max,
    autoModeEnabled: true,
    cadenceMode: mode,
    recordSessions: false,
    transcriptFile: null,
  };
  // Real clock: the recording is shifted onto the wall clock so its lines
  // arrive at their original pace and the room sees them as fresh.
  if (clock === "real") {
    const shift = realNow() + 5_000 - recording.from;
    for (const line of recording.lines) line.at += shift;
    recording.from += shift;
    recording.to += shift;
  }
  const startAt = recording.from - 5_000;
  const virtual = clock === "virtual" ? installVirtualClock(startAt) : null;
  const bot = new BotManager(views, store, provider, () => {});
  bot.setAccounts(store.slots.map((slot, i) => ({ slot, login: logins[i] })));
  bot.start({ manualTicks: true });
  const wall0 = realNow();
  try {
    if (virtual) {
      while (virtual.now < recording.to + 5_000) {
        virtual.now += tickMs;
        virtual.fireDue();
        views.releaseUntil(virtual.now);
        await bot.tick();
        await drain();
        virtual.fireDue();
        await drain();
        onTick(virtual.now);
      }
    } else {
      while (realNow() < recording.to + 5_000) {
        const now = realNow();
        views.releaseUntil(now);
        await bot.tick();
        onTick(now);
        await new Promise((resolve) => realSetTimeout(resolve, tickMs));
      }
    }
  } finally {
    bot.stop();
    if (virtual) virtual.restore();
  }
  return { bot, store, wallMs: realNow() - wall0 };
}

/** The numbers the benchmark and the acceptance targets are read from. */
function summarise({ bot, views, provider, recording, store }) {
  const status = bot.getStatus();
  const totals = bot.metricsTotals();
  const gen = status.generation;
  const sends = views.sends.filter((s) => s.ok);
  const spanMin = Math.max(1 / 60, (recording.to - recording.from) / 60_000);
  const gaps = [];
  for (let i = 1; i < sends.length; i += 1) gaps.push((sends[i].at - sends[i - 1].at) / 1000);
  gaps.sort((a, b) => a - b);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(p * arr.length))] : null);
  // The band the operator actually asked for, with no tolerance bolted on.
  const inBand = gaps.filter((g) => g >= store.minInterval && g <= store.maxInterval).length;
  const decisions = bot.decisionLog();
  const count = (outcome) => decisions.filter((d) => d.outcome === outcome).length;
  const invalidated = Object.entries(gen?.invalidatedBy ?? {}).sort((a, b) => b[1] - a[1]);
  const perCall = provider.calls.length ? provider.calls.reduce((a, c) => a + (c.tokens.input + c.tokens.cacheWrite + c.tokens.cacheRead), 0) / provider.calls.length : 0;
  const realised = status.realised;
  return {
    channel: recording.channel,
    mode: store.cadenceMode,
    interval: `${store.minInterval}-${store.maxInterval}s`,
    spanMinutes: Number(spanMin.toFixed(1)),
    realLines: recording.lines.length,
    modelCalls: bot.getStatus().modelCalls,
    callsFailed: gen?.failures ?? 0,
    sent: sends.length,
    sentPerMinute: Number((sends.length / spanMin).toFixed(2)),
    callsPerSent: sends.length ? Number((status.modelCalls / sends.length).toFixed(2)) : null,
    candidatesPerCall: gen && gen.calls ? Number((gen.candidatesGenerated / gen.calls).toFixed(2)) : null,
    validPerCall: gen && gen.calls ? Number((gen.candidatesValid / gen.calls).toFixed(2)) : null,
    sendsPerCall: gen && gen.calls ? Number((sends.length / gen.calls).toFixed(2)) : null,
    candidatesGenerated: gen?.candidatesGenerated ?? 0,
    candidatesValid: gen?.candidatesValid ?? 0,
    invalidated: gen?.candidatesInvalidated ?? 0,
    invalidatedBy: Object.fromEntries(invalidated),
    invalidationRate: gen && gen.candidatesValid ? Number((gen.candidatesInvalidated / gen.candidatesValid).toFixed(3)) : null,
    droppedAtIntake: count("dropped"),
    postGateDropRate: gen && gen.candidatesGenerated ? Number((count("dropped") / gen.candidatesGenerated).toFixed(3)) : null,
    blocked: count("blocked"),
    blockedRate: sends.length + count("blocked") ? Number((count("blocked") / (sends.length + count("blocked"))).toFixed(3)) : null,
    integrity: count("integrity"),
    starvation: gen?.starvation ?? 0,
    starvationMs: gen?.starvationMs ?? 0,
    starvationMaxMs: gen?.starvationMaxMs ?? 0,
    refills: gen?.refills ?? 0,
    refillsBy: gen?.refillsBy ?? {},
    semanticHolds: status.cadence?.semanticHolds ?? 0,
    semanticHoldsBy: status.cadence?.semanticHoldsBy ?? {},
    strictReroutes: status.cadence?.strictReroutes ?? 0,
    sendAttempts: status.cadence?.attempts ?? 0,
    roomUpdates: totals.roomUpdates,
    roomUpdatesPerMinute: Number((totals.roomUpdates / spanMin).toFixed(1)),
    modelCallsPerMinute: Number((status.modelCalls / spanMin).toFixed(2)),
    dispatchP50Ms: totals.dispatchP50Ms ?? null,
    holds: status.cadence?.holds ?? {},
    latencyP50Ms: gen?.latencyP50Ms ?? null,
    latencyP95Ms: gen?.latencyP95Ms ?? null,
    candidateAgeAtSendMs: gen?.candidateAgeAtSendMs ?? null,
    gapP10: q(gaps, 0.1),
    gapP50: q(gaps, 0.5),
    gapP90: q(gaps, 0.9),
    gapMean: gaps.length ? Number((gaps.reduce((a, b) => a + b, 0) / gaps.length).toFixed(2)) : null,
    gapP95: q(gaps, 0.95),
    /** Strictly inside the configured band, no tolerance. */
    gapsInBand: gaps.length ? Number((inBand / gaps.length).toFixed(3)) : null,
    gapsInsideInterval: gaps.length ? Number((gaps.filter((g) => g >= store.minInterval * 0.9 && g <= store.maxInterval * 1.6).length / gaps.length).toFixed(3)) : null,
    tokens: gen?.tokens ?? null,
    promptTokensPerCall: Math.round(perCall),
    tokensPerSent: gen?.tokensPerSent ?? null,
    costPerSent: gen?.costPerSent ?? null,
    epoch: gen?.epoch ?? null,
    realised: realised
      ? { oneWord: realised.session.oneWord, leThree: realised.session.leThree, geEight: realised.session.geEight, caps: realised.session.caps, lower: realised.session.lower, question: realised.session.question, emoji: realised.session.emoji, warnings: realised.warnings, quality: realised.quality }
      : null,
    totals,
  };
}

function printSummary(s) {
  const lines = [
    `${s.channel} · ${s.mode} ${s.interval} · ${s.spanMinutes} min · ${s.realLines} real lines`,
    `  model calls ${s.modelCalls} (${s.callsFailed} failed) · sent ${s.sent} (${s.sentPerMinute}/min) · calls per sent ${s.callsPerSent}`,
    `  candidates per call ${s.candidatesPerCall} · valid per call ${s.validPerCall} · sends per call ${s.sendsPerCall}`,
    `  invalidated ${s.invalidated} of ${s.candidatesValid} (${s.invalidationRate}) → ${JSON.stringify(s.invalidatedBy)}`,
    `  intake drops ${s.droppedAtIntake} (${s.postGateDropRate} of generated) · blocked ${s.blocked} (${s.blockedRate}) · integrity ${s.integrity}`,
    `  room updates ${s.roomUpdates} (${s.roomUpdatesPerMinute}/min) · refills ${s.refills} ${JSON.stringify(s.refillsBy)} · model calls ${s.modelCallsPerMinute}/min`,
    `  starvation ${s.starvation} episodes, ${(s.starvationMs / 1000).toFixed(1)}s total, worst ${(s.starvationMaxMs / 1000).toFixed(1)}s`,
    `  semantic: ${s.semanticHolds} adaptive holds ${JSON.stringify(s.semanticHoldsBy)} · ${s.strictReroutes} strict reroutes`,
    `  holds ${JSON.stringify(s.holds)}`,
    `  latency p50 ${s.latencyP50Ms} p95 ${s.latencyP95Ms} ms · dispatch p50 ${s.dispatchP50Ms} ms · candidate age at send ${s.candidateAgeAtSendMs} ms`,
    `  gaps p10 ${s.gapP10} p50 ${s.gapP50} p90 ${s.gapP90} p95 ${s.gapP95} mean ${s.gapMean} s · in band ${s.gapsInBand} · inside interval ${s.gapsInsideInterval}`,
    `  tokens ${JSON.stringify(s.tokens)} · prompt per call ${s.promptTokensPerCall} · per sent ${s.tokensPerSent} · cost per sent ${s.costPerSent}`,
    `  epoch ${JSON.stringify(s.epoch)}`,
    `  realised ${JSON.stringify(s.realised)}`,
  ];
  console.log(lines.join("\n"));
}

module.exports = {
  BUFFER_POLICY,
  EPOCH_POLICY,
  KnowledgeBase,
  dist,
  loadRecording,
  makeFakeViews,
  makeFakeProvider,
  makeBridgeProvider,
  runReplay,
  summarise,
  printSummary,
  seededRandom,
  installVirtualClock,
  drain,
};
