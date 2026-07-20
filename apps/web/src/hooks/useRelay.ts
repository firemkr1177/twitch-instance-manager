"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChatMessage,
  ClientMessage,
  PublicAccount,
  ServerMessage,
  StreamState,
} from "@/lib/protocol";

const MAX_MESSAGES = 300;
const PING_INTERVAL_MS = 25_000;

export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface Toast {
  id: number;
  level: "info" | "warn" | "error";
  text: string;
}

export function useRelay(channel: string) {
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [accounts, setAccounts] = useState<PublicAccount[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<StreamState>({ live: false, channel });
  const [toasts, setToasts] = useState<Toast[]>([]);

  const socketRef = useRef<WebSocket | null>(null);
  const attemptsRef = useRef(0);
  const closedRef = useRef(false);
  const toastId = useRef(0);

  const pushToast = useCallback((level: Toast["level"], text: string) => {
    const id = ++toastId.current;
    setToasts((current) => [...current, { id, level, text }]);
    setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 6000);
  }, []);

  const send = useCallback((message: ClientMessage) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    closedRef.current = false;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    async function connect() {
      if (closedRef.current) return;
      setStatus(attemptsRef.current === 0 ? "connecting" : "reconnecting");

      // Tickets last 60s, so we mint a fresh one per connection attempt.
      let ticket: string;
      try {
        const response = await fetch("/api/relay-ticket", { method: "POST" });
        if (!response.ok) throw new Error("Could not authenticate with the relay");
        ({ ticket } = (await response.json()) as { ticket: string });
      } catch (error) {
        pushToast("error", (error as Error).message);
        scheduleRetry();
        return;
      }

      const base = process.env.NEXT_PUBLIC_RELAY_URL ?? "ws://localhost:8787";
      const socket = new WebSocket(
        `${base}?ticket=${encodeURIComponent(ticket)}&channel=${encodeURIComponent(channel)}`,
      );
      socketRef.current = socket;

      socket.onopen = () => {
        attemptsRef.current = 0;
        setStatus("open");
        pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS);
      };

      socket.onmessage = (event) => {
        let payload: ServerMessage;
        try {
          payload = JSON.parse(event.data as string) as ServerMessage;
        } catch {
          return;
        }
        handle(payload);
      };

      socket.onclose = () => {
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = null;
        if (closedRef.current) return;
        scheduleRetry();
      };
    }

    function scheduleRetry() {
      setStatus("reconnecting");
      const delay = Math.min(15_000, 500 * 2 ** attemptsRef.current++);
      retryTimer = setTimeout(connect, delay + Math.random() * 400);
    }

    function handle(payload: ServerMessage) {
      switch (payload.type) {
        case "ready":
        case "accounts":
          setAccounts(payload.accounts);
          setSelectedId((current) => {
            if (current && payload.accounts.some((a) => a.id === current)) return current;
            return payload.selectedId ?? payload.accounts[0]?.id ?? null;
          });
          break;
        case "selected":
          setSelectedId(payload.accountId);
          break;
        case "chat":
          setMessages((current) => {
            // EventSub can redeliver on reconnect; drop repeats by message id.
            if (current.some((message) => message.id === payload.message.id)) {
              return current;
            }
            const next = [...current, payload.message];
            return next.length > MAX_MESSAGES
              ? next.slice(next.length - MAX_MESSAGES)
              : next;
          });
          break;
        case "stream":
          setStream(payload.state);
          break;
        case "sendFailed":
          pushToast("error", payload.reason);
          break;
        case "system":
          if (payload.level !== "info") pushToast(payload.level, payload.message);
          break;
      }
    }

    void connect();

    return () => {
      closedRef.current = true;
      if (pingTimer) clearInterval(pingTimer);
      if (retryTimer) clearTimeout(retryTimer);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [channel, pushToast, send]);

  /**
   * Optimistic: the UI flips immediately and tells the relay after. Nothing
   * about the stream or chat socket depends on the selection, so there is
   * nothing to roll back.
   */
  const select = useCallback(
    (accountId: string) => {
      setSelectedId(accountId);
      send({ type: "select", accountId });
    },
    [send],
  );

  const sendChat = useCallback(
    (text: string) => send({ type: "send", text, nonce: crypto.randomUUID() }),
    [send],
  );

  return { status, accounts, selectedId, messages, stream, toasts, select, sendChat };
}
