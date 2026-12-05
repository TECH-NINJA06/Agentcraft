"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useEffect, useState } from "react";
import { api, useSession } from "@/lib/session";
import { Room, RoomSummary } from "@/lib/types";
import { PixelIcon } from "./pixel";
import { SignInBox } from "./SignInBox";

const STATE_LABEL: Record<string, string> = {
  REGISTERED: "LOBBY",
  CONNECTED: "STARTING",
  COUNTDOWN: "STARTING",
  LIVE: "LIVE",
  PODIUM: "LIVE",
  ENDED: "OVER",
  PUBLISHED: "OVER",
  DISPUTED: "OVER",
};

/** /play: make a match for your friends, or join one with its code. */
export function PlayHub() {
  const router = useRouter();
  const { token, ready, signIn, signOut } = useSession();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [hours, setHours] = useState("2");
  const [difficulty, setDifficulty] = useState<"easy" | "normal" | "hard">("normal");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);

  useEffect(() => {
    if (!token) return;
    api<{ rooms: RoomSummary[] }>("/v1/rooms", token)
      .then((d) => setRooms(d.rooms))
      .catch((err) => {
        if (err.status === 401) signOut();
      });
  }, [token, signOut]);

  const join = (e: FormEvent) => {
    e.preventDefault();
    const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (c) router.push(`/play/${c}`);
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const room = await api<Room>("/v1/rooms", token, {
        method: "POST",
        body: JSON.stringify({ name: name.trim(), hours: Number(hours), difficulty }),
      });
      router.push(`/play/${room.code}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto w-full max-w-5xl space-y-8 px-6 py-10">
      <header>
        <h1 className="mc-title-shadow text-[22px] leading-snug text-white sm:text-[28px]">PLAY WITH FRIENDS</h1>
        <p className="mt-3 max-w-2xl text-lg text-zinc-300">
          Make a match and send your friends the code. Everyone adds their agent, you press Start, and you all
          watch it live here.
        </p>
      </header>

      <div className="grid gap-6 md:grid-cols-2">
        {/* Join */}
        <form onSubmit={join} className="mc-panel space-y-4 p-5">
          <h2 className="flex items-center gap-2 font-pixel text-[12px] text-zinc-100">
            <PixelIcon name="portal" size={18} /> JOIN A MATCH
          </h2>
          <p className="text-sm text-zinc-400">Got a code from a friend? Type it in.</p>
          <div className="flex gap-2">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="ABC123"
              maxLength={8}
              autoCapitalize="characters"
              className="min-w-0 flex-1 px-3 py-2 font-mono text-2xl tracking-[0.3em] text-zinc-100"
            />
            <button type="submit" disabled={!code.trim()} className="mc-btn mc-btn-grass px-5 py-2 font-pixel text-[10px] disabled:opacity-50">
              JOIN
            </button>
          </div>
        </form>

        {/* Create */}
        {!ready ? (
          <div className="mc-panel p-5 text-zinc-400">Loading…</div>
        ) : !token ? (
          <SignInBox signIn={signIn} returnTo="/play" title="SIGN IN TO HOST A MATCH" />
        ) : (
          <form onSubmit={create} className="mc-panel space-y-4 p-5">
            <h2 className="flex items-center gap-2 font-pixel text-[12px] text-zinc-100">
              <PixelIcon name="sword" size={18} /> HOST A MATCH
            </h2>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name (optional)"
              maxLength={60}
              className="w-full px-3 py-2 text-base text-zinc-100"
            />
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1 text-sm text-zinc-400">
                <span>Time limit</span>
                <select value={hours} onChange={(e) => setHours(e.target.value)} className="w-full px-2 py-2 text-zinc-100">
                  <option value="0.5">30 minutes</option>
                  <option value="1">1 hour</option>
                  <option value="2">2 hours</option>
                  <option value="4">4 hours</option>
                </select>
              </label>
              <label className="space-y-1 text-sm text-zinc-400">
                <span>Difficulty</span>
                <select
                  value={difficulty}
                  onChange={(e) => setDifficulty(e.target.value as "easy" | "normal" | "hard")}
                  className="w-full px-2 py-2 text-zinc-100"
                >
                  <option value="easy">Easy</option>
                  <option value="normal">Normal</option>
                  <option value="hard">Hard</option>
                </select>
              </label>
            </div>
            <button type="submit" disabled={busy} className="mc-btn mc-btn-gold w-full px-5 py-3 font-pixel text-[11px] disabled:opacity-50">
              {busy ? "MAKING IT…" : "CREATE MATCH"}
            </button>
            {error && <p className="text-sm text-[var(--color-redstone)]">{error}</p>}
          </form>
        )}
      </div>

      {token && rooms.length > 0 && (
        <section className="space-y-3">
          <h2>Your matches</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {rooms.map((r) => (
              <Link key={r.join_code} href={`/play/${r.join_code}`} className="mc-panel flex items-center justify-between gap-3 p-4 hover:brightness-110">
                <div className="min-w-0">
                  <p className="truncate text-base text-zinc-100">{r.name}</p>
                  <p className="text-xs text-zinc-400">{r.is_host ? "You host" : "You play"}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="border-2 border-black bg-zinc-700 px-2 py-0.5 font-pixel text-[8px] text-zinc-100">
                    {STATE_LABEL[r.state] ?? r.state}
                  </span>
                  <span className="font-mono text-xl tracking-widest text-[var(--color-gold)]">{r.join_code}</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      {token && (
        <p className="text-xs text-zinc-500">
          Signed in.{" "}
          <button type="button" onClick={signOut} className="mc-plain text-zinc-400 underline">
            Sign out
          </button>
        </p>
      )}
    </main>
  );
}
