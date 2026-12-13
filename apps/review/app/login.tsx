"use client";

import { useState } from "react";

export default function Login() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: form.get("name"), passcode: form.get("passcode") }),
    }).catch(() => null);
    if (res?.ok) {
      window.location.reload();
      return;
    }
    const body = (await res?.json().catch(() => null)) as { error?: string } | null;
    setError(body?.error ?? "Could not reach the page. Check your connection.");
    setBusy(false);
  }

  return (
    <main className="login">
      <form className="login-card" onSubmit={submit} noValidate>
        <h1>Chat review</h1>
        <p className="help">Messages wait here for you to approve them before they post.</p>
        <label className="field">
          <span className="label">Your name</span>
          <input name="name" autoComplete="nickname" maxLength={24} required autoFocus />
          <span className="hint">Shown to the other reviewers next to what you approve.</span>
        </label>
        <label className="field">
          <span className="label">Passcode</span>
          <input name="passcode" type="password" autoComplete="current-password" required />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </main>
  );
}
