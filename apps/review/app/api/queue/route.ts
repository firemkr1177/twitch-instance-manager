import { NextResponse } from "next/server";
import { currentReviewer } from "@/lib/auth";
import { getStore } from "@/lib/store";

export const dynamic = "force-dynamic";

/**
 * The page polls this. `since` is the last version it saw: when nothing changed
 * the answer is one read and no body. `beat=1` (every few seconds) marks the
 * reviewer online and always returns the full state, so the online list stays fresh.
 */
export async function GET(request: Request) {
  const name = await currentReviewer();
  if (!name) return NextResponse.json({ error: "Signed out." }, { status: 401 });

  const params = new URL(request.url).searchParams;
  const since = Number(params.get("since") ?? -1);
  const beat = params.get("beat") === "1";
  const store = getStore();
  const now = Date.now();

  if (beat) await store.beat(name, now);
  const ver = await store.version();
  if (!beat && ver === since) return NextResponse.json({ ver, unchanged: true });

  const [items, log, reviewers] = await Promise.all([store.pending(now), store.log(), store.reviewers(now)]);
  return NextResponse.json({ ver, items, log, reviewers, now });
}
