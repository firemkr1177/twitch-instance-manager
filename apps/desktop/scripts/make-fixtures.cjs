/**
 * Writes the synthetic recordings the pipeline checks replay: an active room
 * (many viewers, a streamer who types, a spike), a dead room (one viewer who
 * says two things in ten minutes), and a room that reacts hard and often, so
 * the beat saturates as soon as our own accounts join in. Deterministic.
 *
 *   node scripts/make-fixtures.cjs
 */

const fs = require("node:fs");
const path = require("node:path");

const dir = path.join(__dirname, "fixtures");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
}

const VIEWERS = ["ari_", "bloom92", "cxrter", "deja", "eli_k", "fern", "gio", "hxney", "ivy", "jules"];
const LINES = ["W", "lol", "nahhh", "he cooked", "wait what", "LMAOOO", "she said that", "this is wild", "mods sleeping", "yo", "the lighting today", "is this the new mic", "he really left", "not again", "😭😭", "WW", "fire", "who is that", "what game after", "we back", "so true", "ok that was funny", "raid incoming", "she gone", "chat calm down"];
const STREAMER = ["ok we back", "yeah i moved rooms today", "no that was not me lol", "chat relax", "give me a sec", "who said that", "im playing after this", "the mic is new yeah"];

function write(name, events) {
  fs.writeFileSync(path.join(dir, name), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  console.log(`wrote ${name}: ${events.length} events`);
}

{
  const random = rng(42);
  const t0 = 1_800_000_000_000;
  const events = [{ kind: "meta", t: t0, channel: "synthetic", title: "hanging out", category: "Just Chatting", live: true }];
  let t = t0;
  let id = 0;
  const end = t0 + 12 * 60_000;
  while (t < end) {
    const gap = 800 + random() * 4000;
    t += gap;
    const spike = Math.floor((t - t0) / 60_000) % 4 === 2 && (t - t0) % 60_000 < 8_000;
    const n = spike ? 3 : 1;
    for (let i = 0; i < n; i += 1) {
      const streamer = !spike && random() < 0.08;
      events.push({
        kind: "chat",
        t: t + i * 150,
        id: `syn${id++}`,
        author: streamer ? "Synthetic" : VIEWERS[Math.floor(random() * VIEWERS.length)],
        login: streamer ? "synthetic" : undefined,
        text: streamer ? STREAMER[Math.floor(random() * STREAMER.length)] : spike ? ["NAHHHH", "NO WAY", "WHAT", "LMAOOOO"][Math.floor(random() * 4)] : LINES[Math.floor(random() * LINES.length)],
        role: streamer ? "streamer" : "viewer",
        ours: false,
      });
    }
  }
  write("synthetic-active-room.jsonl", events);
}

/**
 * A room that reacts, constantly. A crowd burst every twenty seconds from six
 * or more distinct viewers, so a reaction is nearly always running and our own
 * accounts push it past saturation within a beat or two. This is the room that
 * produced "Quiet — room already reacted": adaptive cadence should go quiet in
 * it, and strict cadence should keep talking about something else.
 */
{
  const random = rng(77);
  const t0 = 1_800_000_000_000;
  const events = [{ kind: "meta", t: t0, channel: "synthetic", title: "reacting", category: "Just Chatting", live: true }];
  const BURST = ["NAHHHH", "NO WAY", "WHAT", "LMAOOOO", "HELLO??", "AYOOO", "WWWW", "im crying"];
  let id = 0;
  const end = t0 + 10 * 60_000;
  for (let t = t0 + 3_000; t < end; t += 20_000) {
    // Seven distinct viewers inside four seconds: unmistakably a crowd.
    for (let i = 0; i < 7; i += 1) {
      events.push({
        kind: "chat",
        t: t + i * 500,
        id: `rx${id++}`,
        author: VIEWERS[(i + Math.floor(random() * 3)) % VIEWERS.length],
        text: BURST[Math.floor(random() * BURST.length)],
        role: "viewer",
        ours: false,
      });
    }
    // Then the room talks about it for a few seconds before the next one.
    for (let i = 0; i < 4; i += 1) {
      events.push({
        kind: "chat",
        t: t + 5_000 + i * 2_200,
        id: `rx${id++}`,
        author: VIEWERS[Math.floor(random() * VIEWERS.length)],
        text: LINES[Math.floor(random() * LINES.length)],
        role: "viewer",
        ours: false,
      });
    }
  }
  events.sort((a, b) => a.t - b.t);
  write("synthetic-reacted-room.jsonl", events);
}

{
  const t0 = 1_800_000_000_000;
  const events = [
    { kind: "meta", t: t0, channel: "synthetic", title: "quiet", category: "Just Chatting", live: true },
    { kind: "chat", t: t0 + 2_000, id: "d1", author: "lonely", text: "hey", role: "viewer", ours: false },
    { kind: "chat", t: t0 + 5 * 60_000, id: "d2", author: "lonely", text: "still here", role: "viewer", ours: false },
    { kind: "chat", t: t0 + 10 * 60_000, id: "d3", author: "lonely", text: "ok bye", role: "viewer", ours: false },
  ];
  write("synthetic-dead-room.jsonl", events);
}
