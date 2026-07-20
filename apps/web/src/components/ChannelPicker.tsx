"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function ChannelPicker({ disabled }: { disabled: boolean }) {
  const router = useRouter();
  const [channel, setChannel] = useState("firemkr");

  function open(event: React.FormEvent) {
    event.preventDefault();
    const clean = channel.trim().toLowerCase().replace(/^@/, "");
    if (clean) router.push(`/studio/${encodeURIComponent(clean)}`);
  }

  return (
    <form onSubmit={open} className="flex gap-2">
      <div className="relative flex-1">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-ink-500">
          twitch.tv/
        </span>
        <input
          value={channel}
          onChange={(event) => setChannel(event.target.value)}
          placeholder="firemkr"
          spellCheck={false}
          className="w-full rounded-lg border border-ink-700 bg-ink-850 py-2.5 pl-[4.75rem] pr-3 text-sm outline-none transition focus:border-grape-500"
        />
      </div>
      <button
        type="submit"
        disabled={disabled}
        className="rounded-lg bg-grape-500 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-grape-600 disabled:opacity-40"
      >
        Open studio
      </button>
    </form>
  );
}
