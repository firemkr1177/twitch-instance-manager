import Link from "next/link";
import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { AccountList } from "@/components/AccountList";
import { ChannelPicker } from "@/components/ChannelPicker";

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; connected?: string }>;
}) {
  const { error, connected } = await searchParams;

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const [{ data: profile }, { data: accounts }] = await Promise.all([
    supabase.from("profiles").select("agency_name").eq("id", user.id).maybeSingle(),
    supabase
      .from("twitch_accounts")
      .select("id, twitch_user_id, login, display_name, avatar_url, slot, status")
      .eq("profile_id", user.id)
      .order("slot", { ascending: true }),
  ]);

  const rows = accounts ?? [];

  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <header className="mb-8 flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-ink-500">
            Agency
          </p>
          <h1 className="text-2xl font-semibold tracking-tight">
            {profile?.agency_name ?? "My Agency"}
          </h1>
        </div>
        <form action="/api/auth/signout" method="post">
          <button
            type="submit"
            className="rounded-lg border border-ink-700 px-3 py-2 text-sm text-ink-300 transition hover:border-ink-500 hover:text-white"
          >
            Sign out
          </button>
        </form>
      </header>

      {error && (
        <p className="mb-6 rounded-lg bg-red-500/10 px-4 py-3 text-sm text-red-300">
          {error}
        </p>
      )}
      {connected && (
        <p className="mb-6 rounded-lg bg-emerald-500/10 px-4 py-3 text-sm text-emerald-300">
          {connected}
        </p>
      )}

      <section className="mb-10">
        <div className="mb-4 flex items-baseline justify-between">
          <h2 className="text-lg font-medium">Connected accounts</h2>
          <span className="text-sm text-ink-500">{rows.length} of 12</span>
        </div>
        <AccountList accounts={rows} />
      </section>

      <section>
        <h2 className="mb-4 text-lg font-medium">Open a channel</h2>
        <ChannelPicker disabled={rows.length === 0} />
        {rows.length === 0 && (
          <p className="mt-3 text-sm text-ink-500">
            Connect at least one Twitch account first.
          </p>
        )}
      </section>

      <footer className="mt-12 border-t border-ink-800 pt-6 text-xs leading-relaxed text-ink-500">
        Every message is typed and sent by hand from the one account you have
        selected. Keep it that way — automated or duplicated messages across
        accounts break the{" "}
        <Link
          href="https://www.twitch.tv/p/legal/terms-of-service/"
          className="underline hover:text-ink-300"
        >
          Twitch Terms of Service
        </Link>{" "}
        and put every connected account at risk.
      </footer>
    </main>
  );
}
