import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { TokenTotals } from "../shared/types";

/**
 * Aligned session recorder.
 *
 * Writes one JSON event per line to a file per channel per day, so a session
 * can later be analysed by `scripts/analyse-corpus.cjs --session` and replayed
 * by `scripts/replay-session.cjs`. Every chat line sits next to the stream
 * title, the category, the streamer's own utterances and, for our accounts,
 * the plan the message came from; every model call sits next to what it cost
 * and what it yielded.
 *
 * Raw data only. Nothing here feeds back into the runtime.
 */

export type SessionEvent =
  | { kind: "meta"; t: number; channel: string; title: string | null; category: string | null; live: boolean | null }
  | {
      kind: "chat";
      t: number;
      id?: string;
      author: string;
      login?: string | null;
      text: string;
      role: "streamer" | "viewer" | "us";
      ours: boolean;
      historical?: boolean;
      emotes?: string[];
    }
  | { kind: "utterance"; t: number; text: string; via: "chat" | "voice" }
  | {
      kind: "sent";
      t: number;
      slot: number;
      identity: string;
      text: string;
      act: string;
      intent: string;
      target: string;
      phase: string;
      lengthClass: string;
      casing: string;
      planId?: string;
      anchorId?: string | null;
      candidateAgeMs?: number;
      dispatchMs?: number;
      /** Valid candidates left after this one went out, for buffer depth over time. */
      queueValid?: number;
      /** How late the message was against the clock's own target, ms. */
      targetErrorMs?: number;
      /** Kept for readers of older recordings. */
      inputTokens?: number;
      outputTokens?: number;
      latencyMs?: number;
    }
  | { kind: "decision"; t: number; outcome: string; reason: string; candidate: string | null }
  | {
      kind: "hold";
      t: number;
      reason: string;
      /** Which kind of thing held the send clock. Semantic only ever in adaptive. */
      holdKind?: string;
      queueValid?: number;
      refillInFlight?: boolean;
    }
  | {
      kind: "batch";
      t: number;
      plans: number;
      candidates: number;
      valid: number;
      latencyMs: number;
      tokens: TokenTotals;
      epochTurn: number;
      snapshot: boolean;
      ok: boolean;
      error: string | null;
    }
  | { kind: "invalidated"; t: number; planId: string; login: string; text: string; reason: string; detail: string; ageMs: number }
  | { kind: "integrity"; t: number; outcome: "mismatch" | "unclaimed" | "blocked"; login: string; expected: string | null; actual: string; messageId: string | null }
  | { kind: "hold"; t: number; reason: string };

export class SessionRecorder {
  private file: string | null = null;
  private failed = false;

  constructor(
    private readonly directory: string,
    private enabled: boolean,
  ) {}

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled && !this.failed;
  }

  /** Starts a new file for this channel. Called when auto mode starts. */
  open(channel: string): string | null {
    if (!this.enabled) return null;
    try {
      if (!existsSync(this.directory)) mkdirSync(this.directory, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 10);
      this.file = join(this.directory, `${channel.replace(/[^a-z0-9_]/gi, "_")}-${stamp}.jsonl`);
      this.failed = false;
      return this.file;
    } catch {
      this.failed = true;
      this.file = null;
      return null;
    }
  }

  currentFile(): string | null {
    return this.file;
  }

  write(event: SessionEvent): void {
    if (!this.enabled || this.failed || !this.file) return;
    try {
      appendFileSync(this.file, JSON.stringify(event) + "\n", "utf8");
    } catch {
      this.failed = true;
    }
  }
}
