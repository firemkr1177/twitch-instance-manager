import { planLine, type MessagePlan } from "./plan";
import type { Room, RoomMessage } from "./room";
import type { StreamState } from "./stream";

/**
 * The batch prompt and its parser.
 *
 * The model receives what is happening, what changed since it last looked,
 * who it is writing as and what kind of line each account wants, and returns
 * one line per plan in a fixed JSON shape. It is never asked whether the turn
 * should exist, to label anything, or to explain.
 *
 * Two request shapes. A **snapshot** opens a fresh model session (or serves
 * a provider with no session) with the recent room. A **delta** continues a
 * session with only the lines that arrived after the model-seen cursor, plus
 * the small state that changed.
 */

export interface BatchPromptInput {
  mode: "snapshot" | "delta";
  channel: string;
  room: Room;
  stream: StreamState;
  /** Lines the model has not seen (delta) or the recent room (snapshot). */
  lines: RoomMessage[];
  omitted: number;
  plans: MessagePlan[];
  /** Our own accounts' recent lines, for repetition avoidance. */
  ownRecent: { login: string; text: string }[];
  /** Retrieved lexicon lines, when any. */
  lexicon: string[];
  /** Emote codes observed in this channel. */
  emotes: string[];
  now?: number;
}

function ago(ms: number): string {
  if (ms < 15_000) return "now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 10 * 60_000) return `${Math.round(ms / 60_000)}m ago`;
  return "earlier";
}

function chatLine(line: RoomMessage, now: number): string {
  const tag = line.speaker === "streamer" ? " [streamer]" : line.speaker === "us" ? " [ours]" : "";
  const when = line.speaker === "streamer" && now - line.at > 30_000 ? ` (${ago(now - line.at)})` : "";
  return `${line.author}${tag}${when}: ${line.text}`;
}

export function buildBatchPrompt(input: BatchPromptInput): string {
  const now = input.now ?? Date.now();
  const { room, stream } = input;
  const blocks: string[] = [];

  // --- what happened -----------------------------------------------------------
  const head = input.mode === "snapshot" ? `[room: ${input.channel}, recent chat, oldest first]` : "[since last batch, oldest first]";
  const lines = input.lines.map((line) => chatLine(line, now));
  if (input.omitted > 0) lines.unshift(`(${input.omitted} older lines skipped)`);
  if (lines.length === 0) lines.push(input.mode === "delta" ? "(nothing new in chat)" : "(no chat yet)");
  blocks.push([head, ...lines].join("\n"));

  // --- state ---------------------------------------------------------------------------
  const state = room.state(now);
  const meta = stream.metadata();
  const stateParts: string[] = [];
  const streamBits: string[] = [];
  if (meta.title) streamBits.push(`"${meta.title}"`);
  if (meta.category) streamBits.push(meta.category);
  if (meta.live === false) streamBits.push("offline");
  if (streamBits.length > 0) stateParts.push(`stream: ${streamBits.join(" · ")}`);
  stateParts.push(`chat: ${state.energy}${state.phase !== "idle" ? `, reaction ${state.phase}` : ""}`);
  const voice = stream.recentUtterances(1, now).filter((u) => u.via === "voice");
  if (voice[0]) stateParts.push(`streamer said out loud ${ago(now - voice[0].at)}: "${voice[0].text}"`);
  const facts = stream.establishedFacts(now).slice(0, 4);
  if (facts.length > 0) stateParts.push(`streamer established (never ask, never contradict): ${facts.map((f) => `${f.subject.replace(/^trip\./, "")} = ${f.value}`).join("; ")}`);
  if (state.openQuestions.length > 0) stateParts.push(`already asked, unanswered (do not re-ask): ${state.openQuestions.map((q) => `"${q}"`).join(", ")}`);
  if (state.saturated) stateParts.push("the current topic has been asked about enough");
  // What the room's saturation rules out. The batch was re-aimed rather than
  // cancelled, so the model is told what is already covered, not that it
  // should say nothing.
  const avoidBeat = input.plans.some((p) => p.avoidBeat);
  const avoidTopic = input.plans.find((p) => p.avoidTopic)?.avoidTopic ?? null;
  if (avoidBeat) stateParts.push("chat has already reacted to that moment: do not react to it again, take another thread");
  if (avoidTopic) stateParts.push(`already covered, move on from it: ${avoidTopic}`);
  const change = stream.recentChanges()[stream.recentChanges().length - 1];
  if (change && now - change.at < 3 * 60_000) stateParts.push(`just changed: ${change.what}`);
  blocks.push(stateParts.join("\n"));

  // --- our own recent lines ---------------------------------------------------------------
  if (input.ownRecent.length > 0) {
    blocks.push(
      "your accounts' recent lines (do not repeat their words or shape):\n" +
        input.ownRecent.map((l) => `${l.login}: ${l.text}`).join("\n"),
    );
  }

  // --- vocabulary for this channel -------------------------------------------------------------
  const vocab: string[] = [];
  vocab.push(input.emotes.length > 0 ? `channel emotes that exist here: ${input.emotes.slice(0, 8).join(", ")} (never any other emote code)` : "no channel emotes are known here: use none");
  if (input.lexicon.length > 0) vocab.push("words that fit only if one genuinely does; plain language is just as good:\n" + input.lexicon.map((l) => `- ${l}`).join("\n"));
  blocks.push(vocab.join("\n"));

  // --- plans ---------------------------------------------------------------------------------------
  blocks.push("plans (one message each):\n" + input.plans.map((plan) => planLine(plan)).join("\n"));

  blocks.push(
    'Return JSON only, no prose: {"candidates":[{"planId":"…","text":"…"}]} with one entry per plan, text exactly as it would appear in chat.',
  );

  return blocks.join("\n\n");
}

export interface ParsedCandidate {
  planId: string;
  text: string;
}

export interface ParseOutcome {
  candidates: ParsedCandidate[];
  /** Plans the model returned nothing usable for. */
  missing: string[];
  /** Replies the model tried to decline with; should be zero. */
  declined: number;
  /** Why parsing failed entirely, when it did. */
  error: string | null;
}

/** How a model might still try to decline. Treated as no candidate, never as a message. */
const DECLINED = /^[([]?\s*(nothing|no message|nothing to say|silence|skip|pass|none)\s*[)\]]?[.!]?$/i;

/**
 * Pulls the candidates out of the model's reply. Tolerant of fences and
 * stray prose around the JSON; strict about the shape inside it.
 */
export function parseBatch(raw: string, plans: MessagePlan[]): ParseOutcome {
  const wanted = new Map(plans.map((p) => [p.planId, p]));
  const outcome: ParseOutcome = { candidates: [], missing: [], declined: 0, error: null };
  const text = raw.replace(/```(?:json)?/gi, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  let parsed: unknown = null;
  if (start !== -1 && end > start) {
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      parsed = null;
    }
  }
  const list = (parsed as { candidates?: unknown })?.candidates;
  if (!Array.isArray(list)) {
    outcome.error = "no candidates array in the reply";
    outcome.missing = plans.map((p) => p.planId);
    return outcome;
  }
  const seen = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const planId = String((entry as { planId?: unknown }).planId ?? "").trim();
    const value = (entry as { text?: unknown }).text;
    if (!wanted.has(planId) || seen.has(planId) || typeof value !== "string") continue;
    let line = value.replace(/\s+/g, " ").trim().replace(/^["'“‘]+|["'”’]+$/g, "").trim();
    if (!line) continue;
    if (DECLINED.test(line)) {
      outcome.declined += 1;
      continue;
    }
    line = line.slice(0, 500);
    seen.add(planId);
    outcome.candidates.push({ planId, text: line });
  }
  outcome.missing = plans.filter((p) => !seen.has(p.planId)).map((p) => p.planId);
  return outcome;
}
