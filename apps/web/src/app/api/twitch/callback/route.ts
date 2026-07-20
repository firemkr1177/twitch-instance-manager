import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createSupabaseAdminClient, createSupabaseServerClient } from "@/lib/supabase/server";
import { encrypt } from "@/lib/crypto";
import { exchangeCode, fetchSelf } from "@/lib/twitch";

const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";

function back(message: string, kind: "error" | "connected" = "error") {
  return NextResponse.redirect(
    new URL(`/dashboard?${kind}=${encodeURIComponent(message)}`, SITE),
  );
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const denied = url.searchParams.get("error_description");

  if (denied) return back(denied);
  if (!code || !state) return back("Twitch returned an incomplete response");

  const expected = request.cookies.get("twitch_oauth_state")?.value;
  if (
    !expected ||
    expected.length !== state.length ||
    !timingSafeEqual(Buffer.from(expected), Buffer.from(state))
  ) {
    return back("Authorization state mismatch — please try again");
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.redirect(new URL("/login", SITE));

  let tokens;
  let twitchUser;
  try {
    tokens = await exchangeCode(code);
    twitchUser = await fetchSelf(tokens.access_token);
  } catch (error) {
    return back((error as Error).message);
  }

  const admin = createSupabaseAdminClient();

  const { data: existing } = await admin
    .from("twitch_accounts")
    .select("id, slot")
    .eq("profile_id", user.id)
    .order("slot", { ascending: true });

  const rows = existing ?? [];
  const alreadyConnected = await admin
    .from("twitch_accounts")
    .select("id")
    .eq("profile_id", user.id)
    .eq("twitch_user_id", twitchUser.id)
    .maybeSingle();

  const payload = {
    login: twitchUser.login,
    display_name: twitchUser.display_name,
    avatar_url: twitchUser.profile_image_url,
    access_token_enc: encrypt(tokens.access_token),
    refresh_token_enc: encrypt(tokens.refresh_token),
    scopes: tokens.scope ?? [],
    expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
    status: "ok" as const,
  };

  // Re-authorising an existing account refreshes its tokens and keeps its slot,
  // so the user's number-key muscle memory survives a reconnect.
  if (alreadyConnected.data) {
    const { error } = await admin
      .from("twitch_accounts")
      .update(payload)
      .eq("id", alreadyConnected.data.id);
    if (error) return back(`Could not update account: ${error.message}`);
    return back(`Reconnected ${twitchUser.display_name}`, "connected");
  }

  if (rows.length >= 12) return back("You already have 12 accounts connected");

  // Lowest free slot, so removing #3 then adding one refills 3 rather than 13.
  const taken = new Set(rows.map((row) => row.slot));
  let slot = 1;
  while (taken.has(slot) && slot <= 12) slot += 1;

  const { error } = await admin.from("twitch_accounts").insert({
    profile_id: user.id,
    twitch_user_id: twitchUser.id,
    slot,
    ...payload,
  });
  if (error) return back(`Could not save account: ${error.message}`);

  const response = back(
    `Connected ${twitchUser.display_name} to slot ${slot}`,
    "connected",
  );
  response.cookies.delete("twitch_oauth_state");
  return response;
}
