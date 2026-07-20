"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";

type Mode = "signin" | "signup";

export function LoginForm({ nextPath }: { nextPath: string }) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("signin");
  const [agencyName, setAgencyName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);

    const supabase = createSupabaseBrowserClient();

    if (mode === "signup") {
      const { data, error: signUpError } = await supabase.auth.signUp({
        email,
        password,
        // Read by the handle_new_user trigger to name the profile row.
        options: { data: { agency_name: agencyName.trim() || "My Agency" } },
      });
      if (signUpError) return setError(signUpError.message);
      if (!data.session) {
        return setNotice("Check your email to confirm the account, then sign in.");
      }
    } else {
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email,
        password,
      });
      if (signInError) return setError(signInError.message);
    }

    startTransition(() => {
      router.replace(nextPath);
      router.refresh();
    });
  }

  return (
    <form
      onSubmit={submit}
      className="rounded-2xl border border-ink-800 bg-ink-900 p-6 shadow-2xl"
    >
      <div className="mb-5 grid grid-cols-2 gap-1 rounded-lg bg-ink-850 p-1">
        {(["signin", "signup"] as const).map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => {
              setMode(value);
              setError(null);
              setNotice(null);
            }}
            className={`rounded-md px-3 py-2 text-sm font-medium transition ${
              mode === value
                ? "bg-grape-500 text-white"
                : "text-ink-300 hover:text-white"
            }`}
          >
            {value === "signin" ? "Sign in" : "Create agency"}
          </button>
        ))}
      </div>

      {mode === "signup" && (
        <Field
          label="Agency name"
          value={agencyName}
          onChange={setAgencyName}
          placeholder="Firemkr Media"
          autoComplete="organization"
        />
      )}

      <Field
        label="Email"
        type="email"
        value={email}
        onChange={setEmail}
        placeholder="you@example.com"
        autoComplete="email"
        required
      />
      <Field
        label="Password"
        type="password"
        value={password}
        onChange={setPassword}
        placeholder="••••••••"
        autoComplete={mode === "signup" ? "new-password" : "current-password"}
        required
        minLength={8}
      />

      {error && (
        <p className="mb-4 rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">
          {error}
        </p>
      )}
      {notice && (
        <p className="mb-4 rounded-lg bg-grape-500/10 px-3 py-2 text-sm text-grape-400">
          {notice}
        </p>
      )}

      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-lg bg-grape-500 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-grape-600 disabled:opacity-50"
      >
        {pending ? "Working…" : mode === "signin" ? "Sign in" : "Create agency"}
      </button>
    </form>
  );
}

function Field({
  label,
  value,
  onChange,
  ...rest
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value">) {
  return (
    <label className="mb-4 block">
      <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-ink-500">
        {label}
      </span>
      <input
        {...rest}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-full rounded-lg border border-ink-700 bg-ink-850 px-3 py-2.5 text-sm outline-none transition placeholder:text-ink-500 focus:border-grape-500"
      />
    </label>
  );
}
