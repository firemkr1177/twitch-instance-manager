import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Aligned session recorder.
 *
 * Writes one JSON event per line to a file per channel per day, so a session
 * can later be analysed by `scripts/analyse-corpus.cjs --session`. The value
 * over a standalone chat scrape is alignment: every chat line sits next to
 * the stream title, the category, the streamer's own utterances and, for our
 * accounts, the plan the message came from. That establishes event -> chat
 * response, which is what the runtime is actually trying to reproduce.
 *
 * Raw data only. Nothing here feeds back into the runtime; the knowledge base
 * is edited by a person after reading the analysis.
 */

export type SessionEvent =
  | { kind: "meta"; t: number; channel: string; title: string | null; category: string | null; live: boolean | null }
  | { kind: "chat"; t: number; author: string; text: string; role: "streamer" | "viewer" | "us"; ours: boolean; emotes?: string[] }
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
      inputTokens: number;
      outputTokens: number;
      latencyMs: number;
    }
  | { kind: "decision"; t: number; outcome: string; reason: string; candidate: string | null };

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
      // One failure is enough: do not spend a disk error on every tick.
      this.failed = true;
    }
  }
}
