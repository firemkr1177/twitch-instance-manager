"use client";

import type { PublicAccount } from "@/lib/protocol";

interface Props {
  accounts: PublicAccount[];
  selectedId: string | null;
  onSelect: (accountId: string) => void;
}

export function AccountSwitcher({ accounts, selectedId, onSelect }: Props) {
  const index = accounts.findIndex((account) => account.id === selectedId);
  const selected = index >= 0 ? accounts[index] : undefined;

  const step = (delta: number) => {
    if (accounts.length === 0) return;
    const next = (index + delta + accounts.length) % accounts.length;
    const target = accounts[next];
    if (target) onSelect(target.id);
  };

  return (
    <div className="border-b border-ink-800 bg-ink-900">
      {/* Active account banner — the thing that must never be ambiguous. */}
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          onClick={() => step(-1)}
          aria-label="Previous account"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-ink-700 text-ink-300 transition hover:border-grape-500 hover:text-white"
        >
          ←
        </button>

        <div className="flex min-w-0 flex-1 items-center gap-3 rounded-lg bg-grape-500/10 px-3 py-2 ring-1 ring-grape-500/40">
          {selected ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={selected.avatarUrl ?? ""}
                alt=""
                className="h-9 w-9 shrink-0 rounded-full bg-ink-800 ring-2 ring-grape-500"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-grape-500 px-1.5 py-0.5 text-[11px] font-bold text-white">
                    {selected.slot}
                  </span>
                  <span className="truncate font-semibold">
                    {selected.displayName}
                  </span>
                </div>
                <p className="truncate text-xs text-ink-300">
                  sending as @{selected.login}
                </p>
              </div>
              {selected.status === "needs_reauth" && (
                <span className="shrink-0 rounded bg-amber-500/15 px-2 py-1 text-[11px] text-amber-400">
                  reconnect
                </span>
              )}
            </>
          ) : (
            <span className="py-1 text-sm text-ink-500">No account selected</span>
          )}
        </div>

        <button
          onClick={() => step(1)}
          aria-label="Next account"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-ink-700 text-ink-300 transition hover:border-grape-500 hover:text-white"
        >
          →
        </button>
      </div>

      {/* Slot rail: click, or press the matching number key. */}
      <div className="flex flex-wrap gap-1.5 px-4 pb-3">
        {accounts.map((account) => {
          const active = account.id === selectedId;
          return (
            <button
              key={account.id}
              onClick={() => onSelect(account.id)}
              title={`${account.displayName} — key ${slotKeyLabel(account.slot)}`}
              className={`flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition ${
                active
                  ? "bg-grape-500 text-white"
                  : "bg-ink-850 text-ink-300 hover:bg-ink-800 hover:text-white"
              }`}
            >
              <span
                className={`font-bold ${active ? "text-white" : "text-ink-500"}`}
              >
                {slotKeyLabel(account.slot)}
              </span>
              <span className="max-w-[7rem] truncate">{account.displayName}</span>
              {account.status === "needs_reauth" && (
                <span className="text-amber-400">!</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Slots 1–9 map to their digit, 10 to 0, 11 to -, 12 to =. */
export function slotKeyLabel(slot: number): string {
  if (slot <= 9) return String(slot);
  if (slot === 10) return "0";
  if (slot === 11) return "-";
  return "=";
}
