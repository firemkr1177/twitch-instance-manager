import { NextResponse } from "next/server";
import { desktopAllowed } from "@/lib/auth";
import { getStore } from "@/lib/store";
import { LIMITS, type ChatLine, type Decision, type ReviewItem } from "@/lib/types";

export const dynamic = "force-dynamic";

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);

/** Accepts only well-formed items. The desktop app is trusted, but its key could leak. */
function readItem(raw: unknown, now: number, skew: number): ReviewItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 64);
  const login = str(r.login, 64);
  const text = str(r.text, LIMITS.textMax);
  const act = str(r.act, 32) ?? "message";
  const expiresAt = typeof r.expiresAt === "number" ? Math.min(r.expiresAt + skew, now + LIMITS.ttlMaxMs) : null;
  if (!id || !/^[\w-]+$/.test(id) || !login || !text || !expiresAt || expiresAt <= now) return null;
  const replyTo = r.replyTo && typeof r.replyTo === "object" ? (r.replyTo as Record<string, unknown>) : null;
  const context = Array.isArray(r.context) ? r.context.slice(-10) : [];
  return {
    id,
    login,
    text,
    act,
    replyTo: replyTo && str(replyTo.author, 64) !== null && str(replyTo.text, 600) !== null
      ? { author: replyTo.author as string, text: replyTo.text as string }
      : null,
    context: context
      .map((line): ChatLine | null => {
        const l = (line ?? {}) as Record<string, unknown>;
        const author = str(l.author, 64);
        const lineText = str(l.text, 600);
        const who = l.who === "streamer" || l.who === "ours" ? l.who : "viewer";
        return author !== null && lineText !== null ? { author, text: lineText, who } : null;
      })
      .filter((line): line is ChatLine => line !== null),
    title: str(r.title, 200),
    category: str(r.category, 100),
    createdAt: typeof r.createdAt === "number" ? r.createdAt + skew : now,
    expiresAt,
  };
}

/**
 * The desktop app calls this about once a second while Review first is on.
 *  push      new messages to review
 *  withdraw  ids it no longer wants reviewed (chat moved on, or it stopped)
 *  since     the last version it saw; decisions are only read when it moved
 */
export async function POST(request: Request) {
  if (!desktopAllowed(request)) return NextResponse.json({ error: "Wrong desktop key." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { push?: unknown; withdraw?: unknown; since?: unknown; now?: unknown } | null;
  if (!body) return NextResponse.json({ error: "Bad request." }, { status: 400 });

  const now = Date.now();
  const store = getStore();
  // Times arrive on the desktop's clock; shift them onto this one so every
  // reviewer's countdown agrees however far the two clocks have drifted.
  const skew = typeof body.now === "number" && Math.abs(now - body.now) < 3_600_000 ? now - body.now : 0;
  const push = (Array.isArray(body.push) ? body.push.slice(0, LIMITS.waitingMax) : [])
    .map((raw) => readItem(raw, now, skew))
    .filter((item): item is ReviewItem => item !== null);
  const withdraw = (Array.isArray(body.withdraw) ? body.withdraw : [])
    .filter((id): id is string => typeof id === "string" && /^[\w-]{1,64}$/.test(id))
    .slice(0, 100);

  // Withdraw first, so the room it frees counts towards the waiting limit.
  await store.withdraw(withdraw);
  const accepted = await store.push(push);
  // Version first, decisions second: a decision landing in between is read now
  // and the stale version makes the next call look again, so none is missed.
  const ver = await store.version();
  const since = typeof body.since === "number" ? body.since : -1;
  const decisions: Decision[] = ver !== since || push.length > 0 ? await store.takeDecisions() : [];
  const reviewers = await store.reviewers(now);
  return NextResponse.json({ ver, decisions, reviewers, accepted });
}
