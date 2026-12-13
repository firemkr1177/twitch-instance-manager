import { NextResponse } from "next/server";
import { currentReviewer } from "@/lib/auth";
import { getStore } from "@/lib/store";
import { LIMITS } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const name = await currentReviewer();
  if (!name) return NextResponse.json({ error: "Signed out." }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { id?: unknown; action?: unknown; text?: unknown } | null;
  const id = typeof body?.id === "string" ? body.id : "";
  const action = body?.action === "approve" || body?.action === "reject" ? body.action : null;
  if (!id || !action) return NextResponse.json({ error: "Bad request." }, { status: 400 });

  // Line breaks cannot be typed into Twitch chat; they become spaces.
  const text = typeof body?.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  if (action === "approve" && (text === "" || text.length > LIMITS.textMax)) {
    return NextResponse.json({ error: `A message needs 1 to ${LIMITS.textMax} characters.` }, { status: 400 });
  }

  const item = await getStore().decide(id, action, text, name, Date.now());
  if (!item) return NextResponse.json({ error: "Someone else handled it, or it expired." }, { status: 409 });
  return NextResponse.json({ ok: true });
}
