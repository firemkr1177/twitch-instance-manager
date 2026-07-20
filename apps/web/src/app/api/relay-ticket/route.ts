import { NextResponse } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { mintRelayTicket } from "@/lib/crypto";

/**
 * The browser never holds a Twitch token. It holds this: a 60-second ticket
 * naming the profile, which the relay verifies on WebSocket upgrade.
 */
export async function POST() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  return NextResponse.json(
    { ticket: mintRelayTicket(user.id) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
