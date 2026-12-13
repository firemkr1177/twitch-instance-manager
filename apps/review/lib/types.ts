/**
 * The wire format between the desktop app and this page. The desktop app keeps
 * its own copy in apps/desktop/src/main/review.ts; change both together.
 */

export interface ChatLine {
  author: string;
  text: string;
  /** "streamer", "viewer", or "ours" (one of the app's own accounts). */
  who: "streamer" | "viewer" | "ours";
}

export interface ReviewItem {
  id: string;
  /** Account that will post it. */
  login: string;
  text: string;
  /** What kind of message the planner asked for: reply, reaction, question... */
  act: string;
  /** The line it answers, when it answers one. */
  replyTo: { author: string; text: string } | null;
  /** The last few chat lines when it was written, oldest first. */
  context: ChatLine[];
  title: string | null;
  category: string | null;
  createdAt: number;
  expiresAt: number;
}

export type Action = "approve" | "reject";

export interface Decision {
  id: string;
  action: Action;
  /** The text to post. Differs from the item's text when the reviewer edited it. */
  text: string;
  by: string;
  at: number;
}

export interface LogEntry {
  id: string;
  login: string;
  action: Action;
  original: string;
  text: string;
  by: string;
  at: number;
}

export const LIMITS = {
  /** Twitch's own chat limit. */
  textMax: 500,
  nameMax: 24,
  /** The desktop app never has more waiting than this; anything past it is refused. */
  waitingMax: 15,
  /** A reviewer counts as online for this long after their page last checked in. */
  onlineMs: 20_000,
  logSize: 30,
  /** Longest a message may wait, whatever the desktop app asks for. */
  ttlMaxMs: 180_000,
  failedLoginsMax: 10,
  failedLoginWindowS: 600,
};
