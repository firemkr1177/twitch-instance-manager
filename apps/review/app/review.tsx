"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LIMITS, type Action, type LogEntry, type ReviewItem } from "@/lib/types";

const POLL_MS = 1_500;
/** How often this page tells the others (and the desktop app) that someone is here. */
const BEAT_MS = 8_000;
const URGENT_MS = 10_000;

const ACTS: Record<string, string> = {
  reply: "Reply",
  reaction: "Reaction",
  question: "Question",
  reflex: "Quick reaction",
  echo: "Echo",
  observation: "Comment",
};

const actLabel = (act: string) => ACTS[act] ?? act.charAt(0).toUpperCase() + act.slice(1);

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

interface QueueResponse {
  ver: number;
  unchanged?: boolean;
  items?: ReviewItem[];
  log?: LogEntry[];
  reviewers?: string[];
  now?: number;
}

export default function Review({ name }: { name: string }) {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const ver = useRef(-1);
  // Server time minus this machine's time, so countdowns match the server.
  const offset = useRef(0);
  const lastBeat = useRef(0);
  // Decided here but maybe not gone from the server's answer yet.
  const decided = useRef(new Set<string>());

  const poll = useCallback(async () => {
    const beat = Date.now() - lastBeat.current >= BEAT_MS;
    const res = await fetch(`/api/queue?since=${ver.current}${beat ? "&beat=1" : ""}`, { cache: "no-store" }).catch(() => null);
    if (res?.status === 401) {
      window.location.reload();
      return;
    }
    if (!res?.ok) {
      setOffline(true);
      return;
    }
    const data = (await res.json()) as QueueResponse;
    setOffline(false);
    if (beat) lastBeat.current = Date.now();
    if (data.unchanged) return;
    ver.current = data.ver;
    if (typeof data.now === "number") offset.current = data.now - Date.now();
    setItems((data.items ?? []).filter((item) => !decided.current.has(item.id)));
    setLog(data.log ?? []);
    setReviewers(data.reviewers ?? []);
    setLoaded(true);
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const loop = async () => {
      // A hidden tab is nobody reviewing: it stops checking in, drops off the
      // online list, and the desktop app stops writing for it.
      if (document.visibilityState === "visible") await poll();
      if (!stopped) timer = window.setTimeout(loop, POLL_MS);
    };
    const wake = () => {
      if (document.visibilityState === "visible") {
        lastBeat.current = 0;
        void poll();
      }
    };
    void loop();
    document.addEventListener("visibilitychange", wake);
    const clock = window.setInterval(() => setNow(Date.now()), 250);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearInterval(clock);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [poll]);

  const serverNow = now + offset.current;
  const visible = items.filter((item) => item.expiresAt > serverNow).sort((a, b) => a.expiresAt - b.expiresAt);
  const current = visible.find((item) => item.id === selected) ?? visible[0] ?? null;
  const stream = visible.find((item) => item.title) ?? null;

  const decide = useCallback(async (item: ReviewItem, action: Action, text: string) => {
    decided.current.add(item.id);
    setItems((prev) => prev.filter((i) => i.id !== item.id));
    setEditing(null);
    setNotice(null);
    const res = await fetch("/api/decide", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: item.id, action, text }),
    }).catch(() => null);
    ver.current = -1;
    if (res?.ok) return;
    if (res?.status === 409) {
      setNotice("Someone else handled that one, or it ran out of time.");
      return;
    }
    // Not decided after all: put it back so it is not lost.
    decided.current.delete(item.id);
    const body = (await res?.json().catch(() => null)) as { error?: string } | null;
    setNotice(body?.error ?? "That did not go through. Check your connection and try again.");
    void poll();
  }, [poll]);

  const startEdit = useCallback((item: ReviewItem) => {
    setSelected(item.id);
    setEditing(item.id);
    setDraft(item.text);
  }, []);

  const draftClean = draft.replace(/\s+/g, " ").trim();
  const draftOk = draftClean.length > 0 && draftClean.length <= LIMITS.textMax;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") return;
      if (!current) return;
      const index = visible.findIndex((item) => item.id === current.id);
      const key = event.key.toLowerCase();
      if (key === "j" || event.key === "ArrowDown") setSelected(visible[Math.min(visible.length - 1, index + 1)]?.id ?? null);
      else if (key === "k" || event.key === "ArrowUp") setSelected(visible[Math.max(0, index - 1)]?.id ?? null);
      else if (key === "a") void decide(current, "approve", current.text);
      else if (key === "r") void decide(current, "reject", "");
      else if (key === "e") startEdit(current);
      else return;
      event.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, visible, decide, startEdit]);

  async function signOut() {
    await fetch("/api/login", { method: "DELETE" }).catch(() => null);
    window.location.reload();
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          Chat review
        </div>
        {stream && (
          <p className="stream" title={stream.title ?? ""}>
            <span className="stream-title">{stream.title}</span>
            {stream.category && <span className="stream-cat">{stream.category}</span>}
          </p>
        )}
        <div className="who">
          <span className="online" title={reviewers.join(", ")}>
            <span className="dot" aria-hidden="true" />
            {reviewers.length === 1 ? "1 reviewer online" : `${reviewers.length} reviewers online`}
          </span>
          <span className="me">{name}</span>
          <button className="btn btn-ghost btn-sm" type="button" onClick={signOut}>
            Sign out
          </button>
        </div>
      </header>

      <main className="layout">
        <section className="queue" aria-labelledby="waiting-title">
          <div className="section-head">
            <h2 id="waiting-title">Waiting</h2>
            <span className="count" aria-live="polite">{visible.length}</span>
            <p className="keys" aria-hidden="true">
              <kbd>J</kbd>
              <kbd>K</kbd> move · <kbd>A</kbd> approve · <kbd>E</kbd> edit · <kbd>R</kbd> reject
            </p>
          </div>

          {offline && (
            <p className="banner banner-bad" role="alert">
              Lost the connection. Trying again…
            </p>
          )}
          {notice && (
            <p className="banner" role="status">
              {notice}
              <button className="banner-close" type="button" aria-label="Dismiss" onClick={() => setNotice(null)}>
                ×
              </button>
            </p>
          )}

          {!loaded ? (
            <p className="empty">Loading…</p>
          ) : visible.length === 0 ? (
            <div className="empty">
              <p className="empty-title">Nothing waiting</p>
              <p>New messages show up here as soon as Auto Mode writes them. Keep this tab open.</p>
            </div>
          ) : (
            <ol className="cards">
              {visible.map((item) => {
                const left = item.expiresAt - serverNow;
                const total = Math.max(1, item.expiresAt - item.createdAt);
                const isCurrent = current?.id === item.id;
                const isEditing = editing === item.id;
                const lines = item.context.slice(-4);
                const replyShown = item.replyTo && lines.some((l) => l.author === item.replyTo?.author && l.text === item.replyTo?.text);
                return (
                  <li
                    key={item.id}
                    className={`card${isCurrent ? " is-current" : ""}`}
                    aria-current={isCurrent ? "true" : undefined}
                    onClick={() => setSelected(item.id)}
                  >
                    <div className="card-head">
                      <span className="account">{item.login}</span>
                      <span className="act">{actLabel(item.act)}</span>
                      <span className={`timer${left < URGENT_MS ? " urgent" : ""}`}>{Math.ceil(left / 1000)}s left</span>
                    </div>
                    <div className="meter" aria-hidden="true">
                      <span style={{ transform: `scaleX(${Math.min(1, Math.max(0, left / total))})` }} />
                    </div>

                    {lines.length > 0 && (
                      <ol className="context" aria-label="Chat before it">
                        {lines.map((line, i) => {
                          const target = item.replyTo && line.author === item.replyTo.author && line.text === item.replyTo.text;
                          return (
                            <li key={i} className={`line ${line.who}${target ? " target" : ""}`}>
                              <span className="author">{line.author}</span>
                              <span className="said">{line.text}</span>
                            </li>
                          );
                        })}
                      </ol>
                    )}
                    {item.replyTo && !replyShown && (
                      <p className="reply-to">
                        Replying to <span className="author">{item.replyTo.author}</span>: {item.replyTo.text}
                      </p>
                    )}

                    {isEditing ? (
                      <form
                        className="edit"
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (draftOk) void decide(item, "approve", draftClean);
                        }}
                      >
                        <label className="sr-only" htmlFor={`edit-${item.id}`}>
                          Edit the message
                        </label>
                        <textarea
                          id={`edit-${item.id}`}
                          // Focused as it mounts, so typing straight after E lands in it.
                          autoFocus
                          onFocus={(event) => event.currentTarget.setSelectionRange(event.currentTarget.value.length, event.currentTarget.value.length)}
                          value={draft}
                          rows={2}
                          maxLength={LIMITS.textMax + 50}
                          onChange={(event) => setDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.shiftKey) {
                              event.preventDefault();
                              if (draftOk) void decide(item, "approve", draftClean);
                            } else if (event.key === "Escape") {
                              setEditing(null);
                            }
                          }}
                        />
                        <div className="edit-foot">
                          <span className={`chars${draftClean.length > LIMITS.textMax ? " over" : ""}`}>
                            {draftClean.length} / {LIMITS.textMax}
                          </span>
                          <span className="edit-hint">Enter sends · Esc cancels</span>
                          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setEditing(null)}>
                            Cancel
                          </button>
                          <button className="btn btn-primary btn-sm" type="submit" disabled={!draftOk}>
                            Approve edited
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        <p className="message">{item.text}</p>
                        <div className="actions">
                          <button className="btn btn-primary" type="button" onClick={() => void decide(item, "approve", item.text)}>
                            Approve <kbd>A</kbd>
                          </button>
                          <button className="btn" type="button" onClick={() => startEdit(item)}>
                            Edit <kbd>E</kbd>
                          </button>
                          <button className="btn btn-danger-ghost" type="button" onClick={() => void decide(item, "reject", "")}>
                            Reject <kbd>R</kbd>
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        <aside className="history" aria-labelledby="history-title">
          <h2 id="history-title">Recent decisions</h2>
          {log.length === 0 ? (
            <p className="help">Nothing decided yet.</p>
          ) : (
            <ol className="log">
              {log.map((entry) => (
                <li key={`${entry.id}-${entry.at}`} className="log-row">
                  <div className="log-head">
                    <span className={`badge ${entry.action}`}>{entry.action === "approve" ? "Approved" : "Rejected"}</span>
                    {entry.action === "approve" && entry.text !== entry.original && <span className="badge edited">Edited</span>}
                    <span className="log-meta">
                      {entry.by} · {ago(serverNow - entry.at)}
                    </span>
                  </div>
                  <p className="log-text">{entry.action === "approve" ? entry.text : entry.original}</p>
                  {entry.action === "approve" && entry.text !== entry.original && <p className="log-was">Was: {entry.original}</p>}
                  <p className="log-account">{entry.login}</p>
                </li>
              ))}
            </ol>
          )}
        </aside>
      </main>
    </div>
  );
}
