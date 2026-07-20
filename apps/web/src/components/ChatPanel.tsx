"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, PublicAccount } from "@/lib/protocol";

interface Props {
  messages: ChatMessage[];
  selected: PublicAccount | undefined;
  onSend: (text: string) => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  disabled: boolean;
}

export function ChatPanel({ messages, selected, onSend, inputRef, disabled }: Props) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);

  // Only auto-scroll while the user is already at the bottom, so reading
  // scrollback isn't yanked away by new messages.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && pinned) element.scrollTop = element.scrollHeight;
  }, [messages, pinned]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onScroll = () => {
      const distance =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      setPinned(distance < 60);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, []);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || disabled) return;
    onSend(text);
    setDraft("");
    setPinned(true);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {messages.length === 0 ? (
          <p className="py-8 text-center text-sm text-ink-500">
            Waiting for chat…
          </p>
        ) : (
          messages.map((message) => (
            <div
              key={message.id}
              className={`rounded px-1.5 py-[3px] text-sm leading-snug ${
                message.selfAccountId ? "bg-grape-500/10" : ""
              }`}
            >
              <span
                className="font-semibold"
                style={{ color: message.color ?? "#a970ff" }}
              >
                {message.displayName}
              </span>
              <span className="text-ink-500">: </span>
              <span className="break-words text-[#efeff1]">{message.text}</span>
            </div>
          ))
        )}
      </div>

      {!pinned && (
        <button
          onClick={() => {
            const element = scrollRef.current;
            if (element) element.scrollTop = element.scrollHeight;
            setPinned(true);
          }}
          className="mx-3 mb-1 rounded bg-ink-800 py-1 text-xs text-ink-300 transition hover:text-white"
        >
          Jump to latest
        </button>
      )}

      <form onSubmit={submit} className="border-t border-ink-800 p-3">
        <div className="relative">
          <input
            ref={inputRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={disabled}
            maxLength={500}
            placeholder={
              selected ? `Send as ${selected.displayName}…` : "No account selected"
            }
            className="w-full rounded-lg border border-ink-700 bg-ink-850 py-2.5 pl-3 pr-16 text-sm outline-none transition placeholder:text-ink-500 focus:border-grape-500 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={disabled || !draft.trim()}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-md bg-grape-500 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-grape-600 disabled:opacity-40"
          >
            Chat
          </button>
        </div>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-500">
          <kbd className="rounded bg-ink-800 px-1">Alt</kbd>+
          <kbd className="rounded bg-ink-800 px-1">1–9</kbd> switch account ·{" "}
          <kbd className="rounded bg-ink-800 px-1">←</kbd>
          <kbd className="rounded bg-ink-800 px-1">→</kbd> when the box is empty
        </p>
      </form>
    </div>
  );
}
