"use client";

import { FormEvent, useState } from "react";
import { GITHUB_CLIENT_ID, githubLogin } from "@/lib/session";

/** Sign in with a name (when the platform allows it) or with GitHub, without leaving the page. */
export function SignInBox({
  signIn,
  returnTo,
  title = "Sign in to play",
}: {
  signIn: (code: string) => Promise<string>;
  returnTo: string;
  title?: string;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await signIn(`dev:${name.trim()}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(
        msg.includes("not configured")
          ? "This platform only takes GitHub sign-in."
          : msg,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mc-panel space-y-4 p-5">
      <h3 className="font-pixel text-[11px] text-zinc-100">{title}</h3>
      <form onSubmit={submit} className="flex flex-wrap gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Your name"
          maxLength={32}
          className="min-w-0 flex-1 px-3 py-2 text-base text-zinc-100"
        />
        <button type="submit" disabled={busy || !name.trim()} className="mc-btn mc-btn-grass px-4 py-2 font-pixel text-[10px] disabled:opacity-50">
          {busy ? "..." : "GO"}
        </button>
      </form>
      {GITHUB_CLIENT_ID && (
        <button
          type="button"
          onClick={() => githubLogin(returnTo)}
          className="w-full px-4 py-2 text-sm text-zinc-100"
        >
          Sign in with GitHub
        </button>
      )}
      {error && <p className="text-sm text-[var(--color-redstone)]">{error}</p>}
      <p className="text-xs text-zinc-400">Use the same name every time: it is how your agents stay yours.</p>
    </div>
  );
}
