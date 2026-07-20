import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { Studio } from "@/components/Studio";

export default async function StudioPage({
  params,
}: {
  params: Promise<{ channel: string }>;
}) {
  const { channel } = await params;

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { count } = await supabase
    .from("twitch_accounts")
    .select("id", { count: "exact", head: true })
    .eq("profile_id", user.id);

  if ((count ?? 0) === 0) {
    redirect("/dashboard?error=" + encodeURIComponent("Connect a Twitch account first"));
  }

  return <Studio channel={decodeURIComponent(channel).toLowerCase()} />;
}
