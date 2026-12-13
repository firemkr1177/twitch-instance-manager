/**
 * Pipeline checks against `dist/` (build first).
 *
 * Units: message identity, send-integrity verification, batch parsing, batch
 * planning, candidate invalidation, the runtime prompt, profile selection,
 * and the split between what the room means and what the send clock does.
 * Then the scheduler properties on a virtual clock with a fake model and a
 * fake Twitch: strict cadence produces roughly one dispatch per interval while
 * healthy, adaptive cadence stays quiet in a dead room, a saturated beat
 * re-aims a strict batch instead of stopping it, and the send clock does not
 * inherit the model's latency.
 *
 *   node scripts/test-pipeline.cjs
 */

const path = require("node:path");
const h = require("./lib/replay-harness.cjs");

const { Room, isQuestion } = require(path.join(h.dist, "room.js"));
const { StreamState } = require(path.join(h.dist, "stream.js"));
const { assessRoom, buildBatch, describeAvoidance, wasRerouted, FRESHNESS_TTL_MS, NO_AVOIDANCE } = require(path.join(h.dist, "plan.js"));
const { CandidateBuffer } = require(path.join(h.dist, "candidates.js"));
const { parseBatch, buildBatchPrompt } = require(path.join(h.dist, "generation.js"));
const { personaFor, newMemory, newSessionMood } = require(path.join(h.dist, "personas.js"));
const { ProfileLibrary } = require(path.join(h.dist, "profiles.js"));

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
const scenario = (name) => console.log("\n" + name);

const OWN = new Set(["ourbot1", "ourbot2"]);
const row = (over) => ({ identity: "twitch", id: over.id, at: over.at ?? Date.now(), author: over.author, login: (over.login ?? over.author).toLowerCase(), text: over.text, isBroadcaster: over.streamer === true, ...over });

(async () => {
  // ---------------------------------------------------------------------------------
  scenario("A. Message identity");
  {
    const room = new Room("streamer");
    const now = Date.now();
    room.ingest([row({ id: "m1", author: "viewer1", text: "W", at: now - 5000 }), row({ id: "m2", author: "viewer1", text: "W", at: now - 4000 })], OWN);
    check("same viewer, same text, two ids → two events", room.size === 2);
    room.ingest([row({ id: "m1", author: "viewer1", text: "W", at: now - 5000 })], OWN);
    check("re-scraped id is not re-admitted", room.size === 2);
    room.ingest([{ identity: "dom", author: "viewer2", text: "lol" }, { identity: "dom", author: "viewer2", text: "lol" }], OWN);
    check("dom fallback still dedups by author+text", room.size === 3);
    const line = room.messageById("m2");
    check("twitch timestamp kept", line && line.at === now - 4000);
    room.ingest([row({ id: "s1", author: "Streamer", login: "streamer", text: "im back", streamer: true })], OWN);
    check("broadcaster via badge", room.messageById("s1").speaker === "streamer");
    room.ingest([row({ id: "d1", author: "dead", text: "gone", deleted: true })], OWN);
    check("deleted rows are not admitted", room.messageById("d1") === null);
    room.ingest([row({ id: "h1", author: "old", text: "scrollback", isHistorical: true, at: now - 60000 })], OWN);
    check("historical line does not start a reaction", room.reaction().phase === "idle");
  }

  // ---------------------------------------------------------------------------------
  scenario("B. Send integrity via the id-keyed echo");
  {
    const room = new Room("streamer");
    const claim = room.claim("worth it or nah", "ask_streamer", 1, "ourbot1", "p1", null);
    room.ingest([row({ id: "e1", author: "ourbot1", text: "worth it or nah" })], OWN);
    let events = room.drainIntegrityEvents();
    check("exact echo is verified", events.length === 1 && events[0].kind === "verified" && events[0].claimId === claim);
    check("verified line carries slot and plan", room.messageById("e1").slot === 1 && room.messageById("e1").planId === "p1");
    room.claim("still offline tho", "observation", 2, "ourbot2", "p2", null);
    room.ingest([row({ id: "e2", author: "ourbot2", text: "bro really explained an acronstill offline tho" })], OWN);
    events = room.drainIntegrityEvents();
    check("glued echo is a mismatch, never verified", events.length === 1 && events[0].kind === "mismatch" && events[0].expected === "still offline tho");
    check("mismatched line is flagged", room.messageById("e2").integrity === "mismatch");
    check("mismatched claim is consumed", room.pendingClaims().length === 0);
    room.ingest([row({ id: "e3", author: "ourbot1", text: "typed by hand" })], OWN);
    events = room.drainIntegrityEvents();
    check("unclaimed own line is reported, not an error", events.length === 1 && events[0].kind === "unclaimed");
  }

  // ---------------------------------------------------------------------------------
  scenario("C. Batch parsing");
  {
    const plans = [{ planId: "p1" }, { planId: "p2" }, { planId: "p3" }];
    const ok = parseBatch('```json\n{"candidates":[{"planId":"p1","text":"W"},{"planId":"p2","text":"(nothing)"},{"planId":"p9","text":"x"}]}\n```', plans);
    check("fenced JSON parsed", ok.candidates.length === 1 && ok.candidates[0].text === "W");
    check("declines are counted, never messages", ok.declined === 1);
    check("unknown plan ids ignored, missing reported", ok.missing.length === 2);
    const bad = parseBatch("Sure! Here you go", plans);
    check("prose without JSON is a parse error", bad.error !== null && bad.candidates.length === 0);
    const quoted = parseBatch('{"candidates":[{"planId":"p1","text":"\\"LETS GO\\""}]}', plans);
    check("wrapping quotes stripped", quoted.candidates[0].text === "LETS GO");
  }

  // ---------------------------------------------------------------------------------
  scenario("D. Batch planning coordinates the room");
  {
    const now = Date.now();
    const room = new Room("streamer");
    const stream = new StreamState("streamer");
    const profiles = new ProfileLibrary();
    const profile = profiles.select(null, "steady", "unknownchannel");
    room.ingest(
      [
        row({ id: "a1", author: "alice", text: "is this the new setup", at: now - 20000 }),
        row({ id: "a2", author: "bob", text: "he really said that lol", at: now - 15000 }),
        row({ id: "a3", author: "Streamer", login: "streamer", text: "yeah we moved rooms today", streamer: true, at: now - 10000 }),
        row({ id: "a4", author: "carol", text: "the lighting is way better", at: now - 5000 }),
      ],
      OWN,
    );
    const personas = ["ourbot1", "ourbot2", "ourbot3", "ourbot4", "ourbot5"].map((login, i) => ({ persona: personaFor(login, i + 1), mood: newSessionMood(), memory: newMemory(), login, slot: i + 1 }));
    const random = h.seededRandom(7);
    const plans = buildBatch({ personas, room, stream, profile, count: 6, realisedEmojiRate: null, random, now });
    check("batch produced", plans.length >= 4 && plans.length <= 6, `${plans.length}`);
    check("at most one question per batch", plans.filter((p) => p.act === "question").length <= 1);
    const anchored = plans.filter((p) => p.anchorId && p.act !== "reflex").map((p) => p.anchorId);
    check("viewer anchors are distinct across the batch", new Set(anchored.filter((id) => id !== "a3")).size === anchored.filter((id) => id !== "a3").length);
    const logins = plans.map((p) => p.login);
    check("no persona gets two plans while others are free", new Set(logins).size === Math.min(plans.length, personas.length));
    check("plans carry expiry by freshness", plans.every((p) => p.expiresAt - p.createdAt === FRESHNESS_TTL_MS[p.freshness]));
    const prompt = buildBatchPrompt({ mode: "snapshot", channel: "streamer", room, stream, lines: room.snapshotLines(14), omitted: 0, plans, ownRecent: [], lexicon: [], emotes: [], now });
    check("prompt lists every plan once", plans.every((p) => (prompt.match(new RegExp(`^${p.planId} · `, "gm")) ?? []).length === 1));
    check("prompt never asks whether to speak", !/\(nothing\)|would type nothing|decide you would/i.test(prompt));
    check("prompt tags the streamer line", /\[streamer\]/.test(prompt));
    check("prompt is compact", prompt.length < 2600, `${prompt.length} chars`);

    // Spike: reflexes converge.
    const spike = new Room("streamer");
    spike.ingest([row({ id: "s0", author: "z", text: "warmup", at: now - 30000 })], OWN);
    spike.ingest(["u1", "u2", "u3", "u4"].map((u, i) => row({ id: `sp${i}`, author: u, text: "NAHHHH NO WAY", at: now - 1000 + i * 100 })), OWN);
    check("crowd burst starts a spike", spike.reaction(now).phase === "spike");
    const spikePlans = buildBatch({ personas, room: spike, stream, profile, count: 6, realisedEmojiRate: null, random, now });
    check("spike batch is mostly reflex/echo", spikePlans.filter((p) => p.act === "reflex" || p.act === "echo").length >= 3);
    check("spike batch asks nothing", spikePlans.every((p) => p.act !== "question"));
  }

  // ---------------------------------------------------------------------------------
  scenario("E. Candidate invalidation is semantic");
  {
    const now = Date.now();
    const room = new Room("streamer");
    const stream = new StreamState("streamer");
    room.ingest([row({ id: "b1", author: "alice", text: "where did he go last week", at: now - 5000 })], OWN);
    const buffer = new CandidateBuffer();
    const mk = (over) => ({
      planId: over.planId ?? "p", login: "ourbot1", slot: 1, act: over.act ?? "plain", target: over.target ?? "none", targetName: null,
      anchorId: over.anchorId ?? null, anchorText: null, anchorSpeaker: over.anchorSpeaker ?? null, relation: "loose", lengthClass: "short", targetWords: 2,
      questionAllowed: over.act === "question", phase: "idle", energy: "steady", casing: "lower", stretch: false, punctuation: "none", emoji: "none", emotes: [], emoteOnly: null, echoOf: null,
      situation: [], freshness: over.freshness ?? "ambient", createdAt: now - (over.age ?? 0), expiresAt: now - (over.age ?? 0) + FRESHNESS_TTL_MS[over.freshness ?? "ambient"],
      roomVersion: room.version, decisiveVersion: room.decisiveVersion, groundingVersion: stream.groundingVersion, roomCursor: room.cursor, profileId: "generic",
    });
    const ctx = () => ({ now, room, stream, sendable: new Set([1]), knownEmotes: new Set(["chanHype"]) });
    buffer.add(mk({ freshness: "moment", age: 9000 }), "W", "react", now - 9000);
    let out = buffer.prune(ctx());
    check("moment candidate expires", out.length === 1 && out[0].reason === "expired");

    buffer.add(mk({ act: "question", target: "streamer" }), "where did you go", "ask_streamer", now);
    stream.ingestChatLine("i went to italy with friends", "streamer", now);
    out = buffer.prune(ctx());
    check("answered question is invalidated", out.length === 1 && (out[0].reason === "answered" || out[0].reason === "grounding-changed"), out[0]?.reason);

    buffer.add(mk({ act: "plain" }), "stream looking clean", "observation", now);
    out = buffer.prune(ctx());
    check("plain remark survives a grounding change", out.length === 0);

    room.ingest([row({ id: "b2", author: "bob", text: "stream looking clean", at: now })], OWN);
    out = buffer.prune(ctx());
    check("someone else said it → duplicate", out.length === 1 && out[0].reason === "duplicate");

    buffer.add(mk({ act: "reaction" }), "kaicQM kaicQM", "emote_reaction", now);
    out = buffer.prune(ctx());
    check("unknown channel emote is invalidated", out.length === 1 && out[0].reason === "unknown-emote");

    buffer.add(mk({ act: "reflex", freshness: "moment", age: 4000 }), "LOL", "react", now - 4000);
    room.ingest([row({ id: "b3", author: "Streamer", login: "streamer", text: "no that was not me", streamer: true, at: now })], OWN);
    out = buffer.prune(ctx());
    check("reflex older than 3s dies on a decisive line", out.length === 1 && out[0].reason === "moment-passed", out[0]?.reason);

    buffer.add(mk({ act: "reflex", freshness: "moment" }), "yooo", "react", now);
    room.ingest(["c1", "c2", "c3", "c4"].map((u, i) => row({ id: `lo${i}`, author: u, text: "lol", at: now })), OWN);
    out = buffer.prune(ctx());
    check("four lols do not invalidate a fresh reflex", out.length === 0);
    const picked = buffer.pick({ now, room, canSend: () => true });
    check("pick returns the remaining candidate", picked && picked.text === "yooo");
    check("pick respects account availability", buffer.pick({ now, room, canSend: () => false }) === null);
  }

  // ---------------------------------------------------------------------------------
  scenario("F. Runtime knowledge and profiles");
  {
    const kb = new h.KnowledgeBase();
    kb.setChannel("yonnajay");
    const system = kb.getSystemPrompt();
    const status = kb.getStatus();
    check("runtime core loads", status.ok && system.length > 500, JSON.stringify(status.missing));
    check("system prompt is dramatically smaller than 11,420 chars", system.length < 6000, `${system.length} chars`);
    check("no silence doctrine in the runtime prompt", !/silence is the most common|typing nothing is a normal outcome|Say nothing when/i.test(system));
    check("no reference-room statistics in the runtime prompt", !/seven messages per second|24%|8k–15k/.test(system));
    check("unknown channel gets the default community notes", /No calibrated profile exists for this channel/.test(system));
    kb.setChannel("kaicenat");
    check("known channel gets its own notes", /A party, not an audience/.test(kb.getSystemPrompt()));
    check("excluded vocabulary still enforced locally", kb.sanitise("that was goated fr").text === "that was" || kb.sanitise("that was goated fr").text === "");
    const profiles = new ProfileLibrary();
    const generic = profiles.select("Just Chatting", "busy", "yonnajay");
    check("unmeasured channel resolves to the conservative prior", generic.id === "generic" && generic.calibrated === false, generic.id);
    const kai = profiles.select("Just Chatting", "busy", "kaicenat");
    check("measured channel resolves to its corpus", kai.id === "just-chatting-large" && kai.calibrated === true, kai.id);
    check("isQuestion no longer fires on 'u good'", !isQuestion("u good") && isQuestion("u good tho") && isQuestion("what game is this"));
  }

  // ---------------------------------------------------------------------------------
  scenario("G. Strict cadence on a virtual clock (fake model, fake Twitch)");
  {
    const random = h.seededRandom(3);
    const file = path.join(__dirname, "fixtures", "synthetic-active-room.jsonl");
    const recording = h.loadRecording(file);
    const logins = Array.from({ length: 6 }, (_, i) => `ourbot${i + 1}`);
    const views = h.makeFakeViews({ recording, logins, random });
    const provider = h.makeFakeProvider({ random });
    const run = await h.runReplay({ recording, provider, views, logins, mode: "strict", min: 1, max: 2, clock: "virtual" });
    const s = h.summarise({ ...run, views, provider, recording });
    check("strict 1–2s produces roughly one message per 1–2s", s.sentPerMinute >= 25 && s.sentPerMinute <= 62, `${s.sentPerMinute}/min`);
    check("median gap inside the interval", s.gapP50 !== null && s.gapP50 >= 0.9 && s.gapP50 <= 2.6, `${s.gapP50}s`);
    check("several sends per model call", s.sendsPerCall !== null && s.sendsPerCall >= 2.5, `${s.sendsPerCall}`);
    check("calls per sent well under 1", s.callsPerSent !== null && s.callsPerSent <= 0.5, `${s.callsPerSent}`);
    check("no (nothing) path exists: declines are zero", (s.totals.invalidatedBy.declined ?? 0) === 0);
    check("post-gate drops stay low", s.postGateDropRate !== null && s.postGateDropRate < 0.15, `${s.postGateDropRate}`);
    check("integrity errors zero with a faithful composer", s.integrity === 0);
    const history = run.bot.getHistory();
    const landed = run.bot.metricsTotals().sent;
    check("the send history holds every landed message", history.messages.length + history.trimmed === landed, `${history.messages.length + history.trimmed} vs ${landed}`);
    check("the send history is chronological", history.messages.every((m, i) => i === 0 || m.at >= history.messages[i - 1].at));
    check("history text is what Twitch echoed back", history.messages.filter((m) => m.verified).length >= history.messages.length - 3, `${history.messages.filter((m) => m.verified).length} of ${history.messages.length}`);
    check("history holds only our own logins", history.messages.every((m) => logins.includes(m.login)));
    // The fake model reaches for an out-of-distribution glyph a third of the
    // time it is offered an emoji at all; none of them may reach chat.
    const glyphs = history.messages.flatMap((m) => m.text.match(/\p{Extended_Pictographic}/gu) ?? []);
    const allowed = new Set(["\u{1F602}", "\u{1F923}", "\u{1F62D}", "\u{1F60D}", "\u{1F639}", "\u{1F601}", "\u{1F970}", "\u2764", "\u{1F5A4}", "\u{1F497}"]);
    check("no out-of-distribution emoji reaches chat", glyphs.every((g) => allowed.has(g)), glyphs.filter((g) => !allowed.has(g)).join(""));
    const withEmoji = history.messages.filter((m) => /\p{Extended_Pictographic}/u.test(m.text)).length;
    check("emoji stay occasional, not decoration", withEmoji / history.messages.length < 0.12, `${(100 * withEmoji / history.messages.length).toFixed(1)}%`);
  }

  scenario("H. Integrity errors are caught when the composer glues");
  {
    const random = h.seededRandom(5);
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-active-room.jsonl"), { minutes: 3 });
    const logins = Array.from({ length: 4 }, (_, i) => `ourbot${i + 1}`);
    const views = h.makeFakeViews({ recording, logins, random, glueRate: 0.5 });
    const provider = h.makeFakeProvider({ random });
    const run = await h.runReplay({ recording, provider, views, logins, mode: "strict", min: 1, max: 2, clock: "virtual" });
    const s = h.summarise({ ...run, views, provider, recording });
    const glued = views.sends.filter((x) => x.glued).length;
    check("every glued post is flagged as an integrity error", glued > 0 && s.integrity === glued, `${s.integrity} of ${glued}`);
    check("glued posts are not counted as verified sends", run.bot.metricsTotals().sent === views.sends.filter((x) => x.ok).length);
    const history = run.bot.getHistory();
    const faithful = new Set(views.sends.filter((x) => x.ok && !x.glued).map((x) => x.text));
    check("no glued line survives in the send history", history.messages.every((m) => !/^hey wh/.test(m.text)));
    check("the send history holds only faithful sends", history.messages.every((m) => faithful.has(m.text)));
    check("the send history never outruns the faithful sends", history.messages.length + history.trimmed <= faithful.size + 2, `${history.messages.length + history.trimmed} vs ${faithful.size}`);
  }

  scenario("I. Adaptive cadence stays quiet in a dead room");
  {
    const random = h.seededRandom(9);
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-dead-room.jsonl"));
    const logins = Array.from({ length: 4 }, (_, i) => `ourbot${i + 1}`);
    const views = h.makeFakeViews({ recording, logins, random });
    const provider = h.makeFakeProvider({ random });
    const run = await h.runReplay({ recording, provider, views, logins, mode: "adaptive", min: 1, max: 2, clock: "virtual" });
    const s = h.summarise({ ...run, views, provider, recording });
    check("dead room: far below the interval rate", s.sentPerMinute < 8, `${s.sentPerMinute}/min`);
    // One silence-break per 45 s, each refilling a small buffer: about 13 calls in ten minutes.
    check("dead room: model calls stay rare", s.modelCalls <= 20, `${s.modelCalls}`);
    const strictRun = await (async () => {
      const r2 = h.seededRandom(9);
      const v2 = h.makeFakeViews({ recording, logins, random: r2 });
      const p2 = h.makeFakeProvider({ random: r2 });
      const run2 = await h.runReplay({ recording, provider: p2, views: v2, logins, mode: "strict", min: 1, max: 2, clock: "virtual" });
      return h.summarise({ ...run2, views: v2, provider: p2, recording });
    })();
    check("strict keeps talking in the same dead room", strictRun.sentPerMinute > s.sentPerMinute * 3, `${strictRun.sentPerMinute}/min`);
  }

  // ---------------------------------------------------------------------------------
  scenario("J. A saturated beat changes the plan, not the clock");
  {
    const now = Date.now();
    const room = new Room("streamer");
    const stream = new StreamState("streamer");
    const profiles = new ProfileLibrary();
    const profile = profiles.select(null, "busy", "unknownchannel");
    const ours = new Set(["ourbot1", "ourbot2", "ourbot3", "ourbot4"]);
    // A crowd burst: seven distinct viewers inside three seconds.
    room.ingest(
      ["u1", "u2", "u3", "u4", "u5", "u6", "u7"].map((u, i) =>
        row({ id: `bx${i}`, author: u, text: "NAHHHH NO WAY", at: now - 6000 + i * 400 }),
      ),
      ours,
    );
    check("crowd burst starts a spike", room.reaction(now).phase === "spike");
    const beatId = room.reaction(now).eventId;

    // Then the room works the beat over. Two viewers only, so this is the
    // tail of the same moment rather than a second crowd, and our own
    // accounts join in until the beat is covered.
    room.ingest(
      [
        row({ id: "t0", author: "u1", text: "he really did that", at: now - 2600 }),
        row({ id: "t1", author: "u2", text: "still cant believe it", at: now - 2400 }),
        row({ id: "t2", author: "u1", text: "replay it", at: now - 2200 }),
        row({ id: "t3", author: "u2", text: "same energy every time", at: now - 2000 }),
        row({ id: "t4", author: "u1", text: "chat is done for", at: now - 1800 }),
      ],
      ours,
    );
    room.ingest(
      ["ourbot1", "ourbot2", "ourbot3", "ourbot4"].map((u, i) =>
        row({ id: `ox${i}`, author: u, login: u, text: ["W", "LMAO", "no way", "yooo"][i], at: now - 1500 + i * 300 }),
      ),
      ours,
    );
    const reaction = room.reaction(now);
    check(
      "the beat now counts as covered",
      reaction.reactions >= 8 && reaction.ourReactions >= 3,
      `${reaction.reactions} reactions, ${reaction.ourReactions} ours`,
    );

    const assessment = assessRoom({ room, stream, lastSentAt: now - 1000, intervalMs: 1000, now });
    check('adaptive would hold on "room already reacted"', assessment.hold === "room already reacted", String(assessment.hold));
    check("the same finding is exposed as a semantic fact", assessment.semantics.beatSaturated === true);
    check("and as an instruction to the planner, not a stop", assessment.avoid.currentBeat === true && assessment.avoid.preferMove === true);
    check("the panel can name what strict does about it", describeAvoidance(assessment.avoid) !== null, String(describeAvoidance(assessment.avoid)));

    const personas = ["ourbot1", "ourbot2", "ourbot3", "ourbot4", "ourbot5"].map((login, i) => ({
      persona: personaFor(login, i + 1),
      mood: newSessionMood(),
      memory: newMemory(),
      login,
      slot: i + 1,
    }));

    const withoutAvoid = buildBatch({ personas, room, stream, profile, count: 5, realisedEmojiRate: null, random: h.seededRandom(4), now });
    check("without avoidance the spike still gets reflexes", withoutAvoid.some((p) => p.act === "reflex" || p.act === "echo"));

    const rerouted = buildBatch({
      personas,
      room,
      stream,
      profile,
      count: 5,
      realisedEmojiRate: null,
      avoid: assessment.avoid,
      random: h.seededRandom(4),
      now,
    });
    check("a covered beat still produces a full batch", rerouted.length >= 4, `${rerouted.length}`);
    check("nothing in it reacts to the covered beat again", rerouted.every((p) => p.act !== "reflex" && p.act !== "echo"));
    check("nothing in it is anchored to the beat's own line", beatId === null || rerouted.every((p) => p.anchorId !== beatId));
    check("no question is forced in its place", rerouted.filter((p) => p.act === "question").length <= 1);
    check("the batch is marked as re-aimed", wasRerouted(rerouted) === true);
    check("and an ordinary batch is not", wasRerouted(withoutAvoid) === false);

    const prompt = buildBatchPrompt({
      mode: "snapshot",
      channel: "streamer",
      room,
      stream,
      lines: room.snapshotLines(14),
      omitted: 0,
      plans: rerouted,
      ownRecent: [],
      lexicon: [],
      emotes: [],
      now,
    });
    check("the prompt says the moment is covered", /already reacted to that moment/.test(prompt));
    check("the prompt still never asks whether to speak", !/\(nothing\)|would type nothing|decide you would/i.test(prompt));
  }

  // ---------------------------------------------------------------------------------
  scenario("K. Strict re-aims where adaptive goes quiet");
  {
    const file = path.join(__dirname, "fixtures", "synthetic-reacted-room.jsonl");
    const logins = Array.from({ length: 12 }, (_, i) => `ourbot${i + 1}`);
    const once = async (mode) => {
      const random = h.seededRandom(13);
      const recording = h.loadRecording(file);
      const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta });
      const provider = h.makeFakeProvider({ random });
      const run = await h.runReplay({ recording, provider, views, logins, mode, min: 1, max: 2, clock: "virtual", tickMs: 25 });
      return h.summarise({ ...run, views, provider, recording, bot: run.bot });
    };
    const strict = await once("strict");
    const adaptive = await once("adaptive");

    check("adaptive holds on the covered beat", (adaptive.semanticHoldsBy["room already reacted"] ?? 0) > 0, JSON.stringify(adaptive.semanticHoldsBy));
    check("strict never holds on a semantic condition", strict.semanticHolds === 0, `${strict.semanticHolds}`);
    check("strict re-aims the batch instead", strict.strictReroutes > 0, `${strict.strictReroutes}`);
    check("strict keeps the configured cadence in the same room", strict.gapP50 >= 1 && strict.gapP50 <= 2.2, `${strict.gapP50}s`);
    check("adaptive posts far less in it", strict.sentPerMinute > adaptive.sentPerMinute * 2, `${strict.sentPerMinute} vs ${adaptive.sentPerMinute}`);
    check("strict's holds are all hard blockers", Object.keys(strict.holds).every((r) => !/already reacted|nothing new|% of recent chat|nobody in chat/.test(r)), JSON.stringify(strict.holds));
  }

  // ---------------------------------------------------------------------------------
  scenario("L. The send clock does not inherit the model's latency");
  {
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-active-room.jsonl"));
    const logins = Array.from({ length: 16 }, (_, i) => `ourbot${i + 1}`);
    const slow = await (async () => {
      const random = h.seededRandom(17);
      const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta, sendMs: () => 120 });
      // Six seconds a call: four times the forensic p50, and far longer than
      // the interval. The buffer is what keeps the clock honest.
      const provider = h.makeFakeProvider({ random, medianMs: 6000, sigma: 0.2 });
      const run = await h.runReplay({ recording, provider, views, logins, mode: "strict", min: 1, max: 2, clock: "virtual", tickMs: 25 });
      return h.summarise({ ...run, views, provider, recording });
    })();
    check("a 6 s model still leaves the median gap in band", slow.gapP50 >= 1 && slow.gapP50 <= 2, `${slow.gapP50}s`);
    check("most gaps stay in band", slow.gapsInBand !== null && slow.gapsInBand >= 0.6, `${slow.gapsInBand}`);
    check("starvation is bounded, not constant", slow.starvationMs < 60_000, `${slow.starvationMs} ms`);
    check("one refill request at a time, not one per starved slot", slow.refills <= slow.modelCalls, `${slow.refills} refills, ${slow.modelCalls} calls`);
  }

  // ---------------------------------------------------------------------------------
  scenario("M. The send clock is anchored on the landed message");
  {
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-active-room.jsonl"), { minutes: 6 });
    const logins = Array.from({ length: 16 }, (_, i) => `ourbot${i + 1}`);
    const at = async (sendMs) => {
      const random = h.seededRandom(23);
      const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta, sendMs: () => sendMs });
      const provider = h.makeFakeProvider({ random });
      const run = await h.runReplay({ recording, provider, views, logins, mode: "strict", min: 1, max: 2, clock: "virtual", tickMs: 20 });
      return h.summarise({ ...run, views, provider, recording });
    };
    const fast = await at(100);
    const slowComposer = await at(900);
    check("a fast composer lands almost every gap in band", fast.gapsInBand >= 0.9, `${fast.gapsInBand}`);
    check(
      "a composer nine times slower does not add itself to the gap",
      Math.abs(slowComposer.gapMean - fast.gapMean) < 0.2,
      `${fast.gapMean}s vs ${slowComposer.gapMean}s`,
    );
    check("neither drifts away from the band centre", Math.abs(fast.gapMean - 1.5) < 0.2 && Math.abs(slowComposer.gapMean - 1.5) < 0.2, `${fast.gapMean}, ${slowComposer.gapMean}`);
  }

  // ---------------------------------------------------------------------------------
  scenario("N. The three loops run on their own timers (real clock)");
  {
    // Everything above drives tick() by hand. This is the path the app
    // actually takes: start() schedules three independent timers, and a slow
    // room pass must not be able to delay a send.
    const { BotManager } = require(path.join(h.dist, "bot.js"));
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-active-room.jsonl"), { minutes: 4 });
    const shift = Date.now() - recording.from;
    for (const line of recording.lines) line.at += shift;
    const logins = Array.from({ length: 8 }, (_, i) => `ourbot${i + 1}`);
    const random = h.seededRandom(31);
    const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta, sendMs: () => 60 });
    // A chat scrape that takes 1.2 s — slower than the whole configured
    // interval. Under one shared tick this alone set the cadence.
    const innerReadChat = views.readChat;
    let scrapes = 0;
    views.readChat = async (limit) => {
      scrapes += 1;
      views.releaseUntil(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return innerReadChat(limit);
    };
    const innerGate = views.sendGate;
    const firstProbe = new Map();
    views.sendGate = async (slot, waitMs) => {
      if (!firstProbe.has(slot)) firstProbe.set(slot, Date.now());
      return innerGate(slot, waitMs);
    };
    const provider = h.makeFakeProvider({ random, medianMs: 800, sigma: 0.2 });
    const store = {
      channel: recording.channel,
      slots: logins.map((_, i) => i + 1),
      minChatters: 1,
      minInterval: 1,
      maxInterval: 2,
      autoModeEnabled: true,
      cadenceMode: "strict",
      recordSessions: false,
      transcriptFile: null,
    };
    const bot = new BotManager(views, store, provider, () => {});
    bot.setAccounts(store.slots.map((slot, i) => ({ slot, login: logins[i] })));
    views.releaseUntil(Date.now());
    const startedAt = Date.now();
    bot.start();
    // Long enough that the median is taken over enough gaps to mean
    // something. At nine seconds this measured three, and a median of three
    // samples reported the warm-up rather than the cadence.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    const status = bot.getStatus();
    bot.stop();

    const sends = views.sends.filter((x) => x.ok);
    const gaps = [];
    for (let i = 1; i < sends.length; i += 1) gaps.push((sends[i].at - sends[i - 1].at) / 1000);
    const median = gaps.length ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : null;
    const firstSendMs = sends.length ? sends[0].at - startedAt : null;
    check("the live timers post without any manual tick", gaps.length >= 5, `${sends.length} sends, ${gaps.length} gaps`);
    check("a 1.2 s scrape does not become the cadence", median !== null && median < 1.2 * 2, `median gap ${median}s`);
    // Every slot with no reading at all is probed on the pass that finds it.
    // One per pass meant the last of the accounts was unpickable for eleven
    // seconds behind a 1.2 s scrape, and the send clock spent them saying
    // nobody could send. (The cooldown hold that remains is the real one:
    // eight accounts at a 7 s per-account floor do sometimes all cool at once.)
    const slowestProbe = Math.max(...logins.map((_, i) => (firstProbe.get(i + 1) ?? Infinity) - startedAt));
    check("every account is given a readiness reading in the first pass or two", slowestProbe < 3_000, `slowest first probe +${slowestProbe} ms`);
    check("warm-up is not gated on probing one account per scrape", firstSendMs !== null && firstSendMs < 4_000, `first send +${firstSendMs} ms`);
    check("the room loop kept scraping underneath", scrapes >= 5, `${scrapes} scrapes`);
    check("room state is reported apart from send state", status.room !== null && typeof status.room.note === "string", JSON.stringify(status.room && status.room.note));
    check("strict reports no semantic hold", status.cadence.lastHoldKind !== "semantic", String(status.cadence.lastHoldKind));
    check("and never phrases one as auto mode stopping", status.holdReason === null || !/already reacted|Quiet —/.test(status.holdReason), String(status.holdReason));
    check("stop() clears every timer", bot.getStatus().running === false);
  }

  // ---------------------------------------------------------------------------------
  scenario("O. Review first: nothing posts until a reviewer approves it (real clock, fake review page)");
  {
    const { BotManager, REVIEW_POLICY } = require(path.join(h.dist, "bot.js"));
    const recording = h.loadRecording(path.join(__dirname, "fixtures", "synthetic-active-room.jsonl"), { minutes: 4 });
    const shift = Date.now() - recording.from;
    for (const line of recording.lines) line.at += shift;
    const logins = Array.from({ length: 6 }, (_, i) => `ourbot${i + 1}`);
    const random = h.seededRandom(47);
    const views = h.makeFakeViews({ recording, logins, random, meta: recording.meta, sendMs: () => 60 });
    const innerReadChat = views.readChat;
    views.readChat = async (limit) => {
      views.releaseUntil(Date.now());
      return innerReadChat(limit);
    };
    const provider = h.makeFakeProvider({ random, medianMs: 300, sigma: 0.2 });

    // The page, reduced to what the desktop sees of it.
    const page = { pending: new Map(), decisions: [], reviewers: ["sam"], ver: 0, calls: 0, maxPending: 0, badAuth: 0 };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      page.calls += 1;
      if (init.headers.authorization !== "Bearer test-key") page.badAuth += 1;
      const body = JSON.parse(init.body);
      for (const id of body.withdraw) page.pending.delete(id);
      const accepted = [];
      for (const item of body.push) {
        if (page.pending.size >= REVIEW_POLICY.maxWaiting) break;
        page.pending.set(item.id, item);
        accepted.push(item.id);
      }
      page.maxPending = Math.max(page.maxPending, page.pending.size);
      const decisions = page.decisions.splice(0);
      return { ok: true, status: 200, json: async () => ({ ver: ++page.ver, decisions, reviewers: page.reviewers, accepted }) };
    };
    const decide = (item, action, text) => {
      page.pending.delete(item.id);
      page.decisions.push({ id: item.id, action, text, by: "sam", at: Date.now() });
    };

    const store = {
      channel: recording.channel,
      slots: logins.map((_, i) => i + 1),
      minChatters: 1,
      minInterval: 1,
      maxInterval: 2,
      autoModeEnabled: true,
      cadenceMode: "strict",
      recordSessions: false,
      transcriptFile: null,
      reviewFirst: true,
      reviewUrl: "http://review.test",
      reviewKey: "test-key",
      reviewWaitSeconds: 45,
    };
    const bot = new BotManager(views, store, provider, () => {});
    bot.setAccounts(store.slots.map((slot, i) => ({ slot, login: logins[i] })));
    views.releaseUntil(Date.now());
    bot.start();
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      await wait(5_000);
      const waitingFirst = [...page.pending.values()];
      check("messages reach the review page", waitingFirst.length > 0, `${waitingFirst.length} waiting`);
      check("nothing posts before anyone approves", views.sends.length === 0, `${views.sends.length} sent`);
      check("never more than the waiting limit on the page", page.maxPending <= REVIEW_POLICY.maxWaiting, `max ${page.maxPending}`);
      check("each item carries the chat it answers", waitingFirst.every((item) => Array.isArray(item.context) && item.context.length > 0));
      check("the desktop key is sent with every call", page.badAuth === 0, `${page.badAuth} calls without it`);
      const status = bot.getStatus();
      check("status reports the reviewer and the queue", status.review && status.review.connected && status.review.reviewers[0] === "sam" && status.review.waiting > 0, JSON.stringify(status.review));
      check("the hold names the wait", /waiting for approval/i.test(status.holdReason ?? ""), String(status.holdReason));

      const [toEdit, toReject] = waitingFirst;
      decide(toEdit, "approve", "edited by the reviewer");
      if (toReject) decide(toReject, "reject", "");
      await wait(3_000);
      const sent = views.sends.filter((x) => x.ok).map((x) => x.text);
      check("the approved message posts, with the reviewer's edit", sent.includes("edited by the reviewer"), JSON.stringify(sent));
      check("only approved messages post", sent.length === 1, `${sent.length} sent`);
      check("the rejected message never posts", !toReject || !sent.includes(toReject.text));
      const after = bot.getStatus().review;
      check("approvals, rejections and edits are counted", after.approved === 1 && after.edited === 1 && after.rejected === (toReject ? 1 : 0), JSON.stringify(after));

      // Everyone closes the page: nothing more is written for nobody.
      page.reviewers = [];
      const callsBefore = provider.calls ?? null;
      await wait(2_500);
      const generation = bot.getStatus().generation;
      check("with nobody reviewing, generation holds and says why", /nobody has the review page open/.test(generation.refillHold ?? ""), String(generation.refillHold));
      void callsBefore;
    } finally {
      bot.stop();
      await wait(500);
      globalThis.fetch = realFetch;
    }
    check("stopping takes everything off the review page", page.pending.size === 0, `${page.pending.size} left`);
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log("  - " + f);
  process.exit(failures.length === 0 ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
