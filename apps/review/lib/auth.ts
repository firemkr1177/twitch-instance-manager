import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { LIMITS } from "./types.ts";

/**
 * Two secrets, set as Vercel environment variables:
 *  - REVIEW_PASSCODE, shared with the reviewers. Signs them in to the page.
 *  - DESKTOP_KEY, pasted into the desktop app. Lets it send and collect messages.
 * Knowing one does not give the other. Changing either signs every reviewer out.
 */

export const COOKIE = "tim_review";
const SESSION_HOURS = 12;

function secrets(): { passcode: string; desktopKey: string } {
  const dev = process.env.NODE_ENV !== "production";
  const passcode = process.env.REVIEW_PASSCODE ?? (dev ? "review" : "");
  const desktopKey = process.env.DESKTOP_KEY ?? (dev ? "dev-key" : "");
  if (!passcode || !desktopKey) throw new Error("REVIEW_PASSCODE and DESKTOP_KEY must be set.");
  return { passcode, desktopKey };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Constant-time comparison, whatever the lengths. */
export function sameSecret(given: string, expected: string): boolean {
  return timingSafeEqual(digest(given), digest(expected));
}

function signingKey(): Buffer {
  const { passcode, desktopKey } = secrets();
  return digest(`tim-session:${passcode}:${desktopKey}`);
}

const sign = (payload: string) => createHmac("sha256", signingKey()).update(payload).digest("base64url");

export function passcodeMatches(given: string): boolean {
  return sameSecret(given, secrets().passcode);
}

/** A display name: trimmed, single-spaced, no control characters, or null when empty. */
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, LIMITS.nameMax);
  return name === "" ? null : name;
}

export function makeSession(name: string, now = Date.now()): { value: string; maxAge: number } {
  const payload = Buffer.from(JSON.stringify({ n: name, e: now + SESSION_HOURS * 3_600_000 })).toString("base64url");
  return { value: `${payload}.${sign(payload)}`, maxAge: SESSION_HOURS * 3600 };
}

export function readSession(value: string | undefined, now = Date.now()): string | null {
  if (!value) return null;
  const [payload, mac] = value.split(".");
  if (!payload || !mac || !sameSecret(mac, sign(payload))) return null;
  try {
    const { n, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { n: unknown; e: unknown };
    if (typeof e !== "number" || e < now) return null;
    return cleanName(n);
  } catch {
    return null;
  }
}

/** The signed-in reviewer's name, or null. */
export async function currentReviewer(): Promise<string | null> {
  return readSession((await cookies()).get(COOKIE)?.value);
}

export function desktopAllowed(request: Request): boolean {
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  return given !== "" && sameSecret(given, secrets().desktopKey);
}

export function clientIp(request: Request): string {
  return (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
}
