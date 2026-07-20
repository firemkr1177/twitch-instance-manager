"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

interface Account {
  id: string;
  twitch_user_id: string;
  login: string;
  display_name: string;
  avatar_url: string | null;
  slot: number;
  status: string;
}

export function AccountList({ accounts }: { accounts: Account[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);

  async function disconnect(account: Account) {
    if (
      !confirm(
        `Disconnect ${account.display_name}? Slot ${account.slot} will be freed. ` +
          `This removes the stored tokens; it does not touch the Twitch account itself.`,
      )
    ) {
      return;
    }
    setBusy(account.id);
    const response = await fetch(`/api/accounts/${account.id}`, { method: "DELETE" });
    setBusy(null);
    if (response.ok) router.refresh();
    else alert("Could not disconnect that account.");
  }

  const slots = Array.from({ length: 12 }, (_, index) => index + 1);
  const bySlot = new Map(accounts.map((account) => [account.slot, account]));

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {slots.map((slot) => {
        const account = bySlot.get(slot);

        if (!account) {
          return (
            <a
              key={slot}
              href="/api/twitch/login"
              className="group flex items-center gap-3 rounded-xl border border-dashed border-ink-700 p-3 transition hover:border-grape-500"
            >
              <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-ink-850 text-sm font-semibold text-ink-500">
                {slot}
              </span>
              <span className="text-sm text-ink-500 transition group-hover:text-grape-400">
                Connect account
              </span>
            </a>
          );
        }

        return (
          <div
            key={account.id}
            className="flex items-center gap-3 rounded-xl border border-ink-800 bg-ink-900 p-3"
          >
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-grape-500/15 text-sm font-semibold text-grape-400">
              {slot}
            </span>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={account.avatar_url ?? ""}
              alt=""
              className="h-8 w-8 shrink-0 rounded-full bg-ink-800"
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{account.display_name}</p>
              <p className="truncate text-xs text-ink-500">
                {account.status === "needs_reauth" ? (
                  <a href="/api/twitch/login" className="text-amber-400 underline">
                    Reconnect needed
                  </a>
                ) : (
                  `@${account.login}`
                )}
              </p>
            </div>
            <button
              onClick={() => disconnect(account)}
              disabled={busy === account.id}
              aria-label={`Disconnect ${account.display_name}`}
              className="shrink-0 rounded-md px-2 py-1 text-xs text-ink-500 transition hover:bg-red-500/10 hover:text-red-400 disabled:opacity-40"
            >
              ✕
            </button>
          </div>
        );
      })}
    </div>
  );
}
