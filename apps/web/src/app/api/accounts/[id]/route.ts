import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function DELETE(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  // Anon client + RLS: the delete policy already scopes this to the caller's
  // own rows, so no service role is needed here.
  const { error } = await supabase.from("twitch_accounts").delete().eq("id", id);
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ ok: true });
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const body = (await request.json()) as { slot?: number };
  const slot = body.slot;

  if (typeof slot !== "number" || slot < 1 || slot > 12) {
    return NextResponse.json({ error: "slot must be 1–12" }, { status: 400 });
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  // Slots are unique per profile. Park the occupant on a temporary negative
  // slot so the swap never trips the unique constraint mid-flight.
  const { data: occupant } = await supabase
    .from("twitch_accounts")
    .select("id, slot")
    .eq("profile_id", user.id)
    .eq("slot", slot)
    .maybeSingle();

  const { data: moving } = await supabase
    .from("twitch_accounts")
    .select("id, slot")
    .eq("id", id)
    .maybeSingle();

  if (!moving) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  if (occupant && occupant.id === id) return NextResponse.json({ ok: true });

  if (occupant) {
    await supabase.from("twitch_accounts").update({ slot: -1 }).eq("id", occupant.id);
  }
  await supabase.from("twitch_accounts").update({ slot }).eq("id", id);
  if (occupant) {
    await supabase
      .from("twitch_accounts")
      .update({ slot: moving.slot })
      .eq("id", occupant.id);
  }

  return NextResponse.json({ ok: true });
}
