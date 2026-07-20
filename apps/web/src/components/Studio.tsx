"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { useRelay } from "@/hooks/useRelay";
import { AccountSwitcher } from "@/components/AccountSwitcher";
import { ChatPanel } from "@/components/ChatPanel";
import { StreamPlayer } from "@/components/StreamPlayer";

/** Keyboard slot map: 1–9, then 0, -, = for slots 10–12. */
const KEY_TO_SLOT: Record<string, number> = {
  Digit1: 1, Digit2: 2, Digit3: 3, Digit4: 4, Digit5: 5, Digit6: 6,
  Digit7: 7, Digit8: 8, Digit9: 9, Digit0: 10, Minus: 11, Equal: 12,
};

export function Studio({ channel }: { channel: string }) {
  const { status, accounts, selectedId, messages, stream, toasts, select, sendChat } =
    useRelay(channel);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(
    () => accounts.find((account) => account.id === selectedId),
    [accounts, selectedId],
  );

  const step = useCallback(
    (delta: number) => {
      if (accounts.length === 0) return;
      const index = accounts.findIndex((account) => account.id === selectedId);
      const next = (index + delta + accounts.length) % accounts.length;
      const target = accounts[next];
      if (target) select(target.id);
    },
    [accounts, selectedId, select],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable === true;

      // Alt+<slot> always wins, even mid-sentence, so you can switch without
      // leaving the message box.
      const slot = KEY_TO_SLOT[event.code];
      if (slot !== undefined && (event.altKey || !typing) && !event.ctrlKey && !event.metaKey) {
        const account = accounts.find((candidate) => candidate.slot === slot);
        if (account) {
          event.preventDefault();
          select(account.id);
          inputRef.current?.focus();
        }
        return;
      }

      if (event.ctrlKey || event.metaKey) return;

      if (event.code === "ArrowLeft" || event.code === "ArrowRight") {
        // Inside the input, arrows only switch accounts when there is no text
        // to move the caret through — otherwise editing would be impossible.
        const input = inputRef.current;
        const editing = typing && input !== null && input.value.length > 0;
        if (editing && !event.altKey) return;
        event.preventDefault();
        step(event.code === "ArrowRight" ? 1 : -1);
        inputRef.current?.focus();
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [accounts, select, step]);

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <header className="flex shrink-0 items-center gap-3 border-b border-ink-800 bg-ink-900 px-4 py-2.5">
        <Link
          href="/dashboard"
          className="rounded-lg border border-ink-700 px-2.5 py-1.5 text-xs text-ink-300 transition hover:border-ink-500 hover:text-white"
        >
          ← Dashboard
        </Link>

        <div className="flex min-w-0 items-center gap-2">
          <span className="font-semibold">{channel}</span>
          {stream.live ? (
            <span className="flex items-center gap-1.5 rounded bg-live/15 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-live">
              <span className="h-1.5 w-1.5 rounded-full bg-live" />
              Live
            </span>
          ) : (
            <span className="rounded bg-ink-800 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-ink-500">
              Offline
            </span>
          )}
          {stream.live && stream.viewerCount !== undefined && (
            <span className="text-xs text-ink-500">
              {stream.viewerCount.toLocaleString()} viewers
            </span>
          )}
        </div>

        {stream.title && (
          <p className="hidden min-w-0 flex-1 truncate text-xs text-ink-500 lg:block">
            {stream.title}
          </p>
        )}

        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-ink-500">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              status === "open"
                ? "bg-emerald-500"
                : status === "closed"
                  ? "bg-red-500"
                  : "bg-amber-500"
            }`}
          />
          {status}
        </span>
      </header>

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="min-h-0 flex-1 bg-black lg:min-w-0">
          <StreamPlayer channel={channel} />
        </div>

        <aside className="flex h-[45vh] w-full shrink-0 flex-col border-t border-ink-800 bg-ink-950 lg:h-auto lg:w-[22rem] lg:border-l lg:border-t-0 xl:w-[24rem]">
          <AccountSwitcher
            accounts={accounts}
            selectedId={selectedId}
            onSelect={select}
          />
          <div className="min-h-0 flex-1">
            <ChatPanel
              messages={messages}
              selected={selected}
              onSend={sendChat}
              inputRef={inputRef}
              disabled={!selected || status !== "open"}
            />
          </div>
        </aside>
      </div>

      <div className="pointer-events-none fixed bottom-4 left-4 z-50 flex flex-col gap-2">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`pointer-events-auto max-w-sm rounded-lg px-3 py-2 text-sm shadow-lg ${
              toast.level === "error"
                ? "bg-red-500/15 text-red-300 ring-1 ring-red-500/30"
                : "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30"
            }`}
          >
            {toast.text}
          </div>
        ))}
      </div>
    </div>
  );
}
