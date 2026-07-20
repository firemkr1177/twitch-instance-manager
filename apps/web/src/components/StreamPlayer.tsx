"use client";

import { memo, useEffect, useState } from "react";

/**
 * Deliberately memoised on `channel` alone. Every chat message re-renders the
 * studio; if this component's props changed with them React would remount the
 * iframe and the stream would restart. The whole point of the app is that it
 * does not.
 */
function StreamPlayerImpl({ channel }: { channel: string }) {
  const [parent, setParent] = useState<string | null>(null);

  // The Twitch embed requires a `parent` matching the hosting hostname, which
  // is only knowable in the browser.
  useEffect(() => setParent(window.location.hostname), []);

  if (!parent) {
    return <div className="h-full w-full animate-pulse bg-ink-900" />;
  }

  const source = new URL("https://player.twitch.tv/");
  source.searchParams.set("channel", channel);
  source.searchParams.set("parent", parent);
  source.searchParams.set("muted", "false");

  return (
    <iframe
      key={channel}
      src={source.toString()}
      title={`${channel} stream`}
      allowFullScreen
      className="h-full w-full border-0"
    />
  );
}

export const StreamPlayer = memo(StreamPlayerImpl);
