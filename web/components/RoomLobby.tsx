"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { ApiError, api, useSession } from "@/lib/session";
import { PortalMeResponse, Room } from "@/lib/types";
import { ConnectionCard } from "./ConnectionCard";
import { BlockAvatar, PixelIcon } from "./pixel";
import { SignInBox } from "./SignInBox";

const MC_NAME = /^[A-Za-z0-9_]{3,16}$/;

function Banner({ kind, text }: { kind: "ok" | "err"; text: string }) {
  return (
    <div
      className={`border-2 border-black p-3 text-sm ${
        kind === "ok" ? "bg-[#1f3a1a] text-[#b9f0a0]" : "bg-[#3a1a1a] text-[#f5b0a8]"
      }`}
    >
      {text}
    </div>
  );
}

function Status({ room }: { room: Room }) {
  if (room.over)
    return (
      <span className="flex items-center gap-2 font-pixel text-[11px] text-zinc-300">
        <PixelIcon name="trophy" size={16} /> MATCH OVER
      </span>
    );
  if (room.live)
    return (
      <span className="flex items-center gap-2 font-pixel text-[11px] text-white">
        <span className="mc-live-dot inline-block" /> LIVE
      </span>
    );
  if (room.starting)
    return <span className="font-pixel text-[11px] text-[var(--color-gold)]">STARTING…</span>;
  return <span className="font-pixel text-[11px] text-zinc-300">LOBBY</span>;
}

/** /play/<code>: the lobby where everyone adds their agent, the host starts, and everyone watches. */
export function RoomLobby({ code }: { code: string }) {
  const { token, ready, signIn, signOut } = useSession();
  const [room, setRoom] = useState<Room | null>(null);
  const [missing, setMissing] = useState(false);
  const [me, setMe] = useState<PortalMeResponse | null>(null);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [pick, setPick] = useState("");
  const [newName, setNewName] = useState("");
  const [newModel, setNewModel] = useState("");
  const [confirmStop, setConfirmStop] = useState(false);

  const load = useCallback(async () => {
    try {
      setRoom(await api<Room>(`/v1/rooms/${code}`, token));
      setMissing(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setMissing(true);
    }
  }, [code, token]);

  const loadMe = useCallback(async () => {
    if (!token) return;
    try {
      setMe(await api<PortalMeResponse>("/v1/me", token));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) signOut();
    }
  }, [token, signOut]);

  // The lobby is a live page: poll the room every few seconds.
  useEffect(() => {
    if (!ready) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    const id = setInterval(load, 3000);
    return () => clearInterval(id);
  }, [ready, load]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadMe();
  }, [loadMe]);

  const run = async (what: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setBanner(null);
    try {
      await what();
      if (ok) setBanner({ kind: "ok", text: ok });
      await load();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const copy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      window.prompt("Copy this:", value);
    }
  };

  if (missing)
    return (
      <main className="mx-auto w-full max-w-xl space-y-4 px-6 py-16 text-center">
        <h1 className="mc-title-shadow text-[20px] text-white">NO SUCH MATCH</h1>
        <p className="text-zinc-300">
          Nothing has the code <span className="font-mono text-xl text-[var(--color-gold)]">{code.toUpperCase()}</span>.
          Check it with whoever sent it.
        </p>
        <Link href="/play" className="mc-btn mc-btn-grass inline-block px-5 py-3 font-pixel text-[10px]">
          BACK
        </Link>
      </main>
    );

  if (!room) return <main className="mx-auto w-full max-w-5xl px-6 py-16 text-zinc-400">Loading the match…</main>;

  const inviteUrl = typeof window !== "undefined" ? `${window.location.origin}/play/${room.code}` : `/play/${room.code}`;
  const inRoom = new Set(room.agents.map((a) => a.agent_id));
  const addable = (me?.agents ?? []).filter((a) => a.status === "verified" && !inRoom.has(a.id));
  const myAgentsIn = room.agents.filter((a) => a.is_mine);
  const full = room.agents.length >= room.max_agents;
  const pickId = addable.some((a) => a.id === pick) ? pick : addable[0]?.id ?? "";

  const addAgent = (agentId: string) =>
    run(() => api(`/v1/rooms/${room.code}/agents`, token, { method: "POST", body: JSON.stringify({ agent_id: agentId }) }));

  const createAndAdd = async (e: FormEvent) => {
    e.preventDefault();
    const name = newName.trim();
    if (!MC_NAME.test(name)) {
      setBanner({ kind: "err", text: "The name must be 3 to 16 letters, digits or _ : it is your agent's Minecraft username." });
      return;
    }
    await run(async () => {
      let teamId = me?.teams[0]?.id;
      if (!teamId) {
        const team = await api<{ id: string }>("/v1/teams", token, { method: "POST", body: JSON.stringify({ name: `${name} team` }) });
        teamId = team.id;
      }
      const agent = await api<{ id: string }>("/v1/agents", token, {
        method: "POST",
        body: JSON.stringify({ team_id: teamId, name, division: "open", model_declared: newModel.trim() || null }),
      });
      await api(`/v1/agents/${agent.id}/verify`, token, { method: "POST" });
      await api(`/v1/rooms/${room.code}/agents`, token, { method: "POST", body: JSON.stringify({ agent_id: agent.id }) });
      setNewName("");
      setNewModel("");
      await loadMe();
    }, `${name} is in.`);
  };

  const started = room.starting || room.live || room.over;

  return (
    <main className="mx-auto w-full max-w-5xl space-y-6 px-6 py-8">
      {/* Title and code */}
      <header className="mc-panel flex flex-wrap items-center justify-between gap-6 p-5">
        <div className="min-w-0 space-y-2">
          <Status room={room} />
          <h1 className="mc-title-shadow truncate text-[18px] leading-snug text-white sm:text-[22px]">{room.name}</h1>
          <p className="text-sm text-zinc-400">
            Host: {room.host ?? "?"} · {room.hours ?? "?"} h · {room.difficulty}
          </p>
        </div>
        <div className="space-y-2 text-right">
          <p className="text-xs uppercase tracking-wider text-zinc-400">Match code</p>
          <p className="font-mono text-5xl leading-none tracking-[0.25em] text-[var(--color-gold)]">{room.code}</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => copy("code", room.code)} className="px-3 py-1 text-xs text-zinc-100">
              {copied === "code" ? "Copied" : "Copy code"}
            </button>
            <button type="button" onClick={() => copy("link", inviteUrl)} className="px-3 py-1 text-xs text-zinc-100">
              {copied === "link" ? "Copied" : "Copy invite link"}
            </button>
          </div>
        </div>
      </header>

      {banner && <Banner {...banner} />}

      {/* Watch: one click for everyone, once it is running */}
      {started && (
        <Link
          href={`/matches/${room.match_id}`}
          className="mc-btn mc-btn-grass flex items-center justify-center gap-3 px-6 py-5 font-pixel text-[14px]"
        >
          <PixelIcon name="play" size={18} /> {room.over ? "SEE THE RESULTS" : "WATCH LIVE"}
        </Link>
      )}

      {room.starting && (
        <Banner
          kind="ok"
          text="The server is starting. Connect your agent now with the details below: the match goes live once every agent has joined (or after 10 minutes)."
        />
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        {/* Players */}
        <section className="mc-panel space-y-3 p-5">
          <h2 className="flex items-center justify-between font-pixel text-[11px] text-zinc-100">
            <span>PLAYERS</span>
            <span className="font-mono text-lg text-zinc-400">
              {room.agents.length}/{room.max_agents}
            </span>
          </h2>
          {room.agents.length === 0 && <p className="text-zinc-400">No agents yet. Add yours, and send the code to your friends.</p>}
          <ul className="space-y-2">
            {room.agents.map((a, i) => (
              <li key={a.agent_id} className="mc-slot flex items-center gap-3 p-2">
                <BlockAvatar name={a.name} index={i} size={36} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-base text-zinc-100">
                    {a.name} {a.is_mine && <span className="text-xs text-[var(--color-gold)]">(yours)</span>}
                  </p>
                  <p className="truncate text-xs text-zinc-400">
                    {a.owner_name ?? "?"}
                    {a.model_declared ? ` · ${a.model_declared}` : ""}
                    {a.division === "sealed" ? " · sealed" : ""}
                  </p>
                </div>
                {room.open && (a.is_mine || room.is_host) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => run(() => api(`/v1/rooms/${room.code}/agents/${a.agent_id}`, token, { method: "DELETE" }))}
                    className="px-2 py-1 text-xs text-zinc-200"
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>

        {/* Right column: sign in, add an agent, host controls */}
        <aside className="space-y-6">
          {ready && !token && <SignInBox signIn={signIn} returnTo={`/play/${room.code}`} title="SIGN IN TO ADD YOUR AGENT" />}

          {token && room.open && (
            <div className="mc-panel space-y-4 p-5">
              <h3 className="font-pixel text-[11px] text-zinc-100">ADD YOUR AGENT</h3>
              {full ? (
                <p className="text-zinc-400">The match is full.</p>
              ) : (
                <>
                  {addable.length > 0 && (
                    <div className="flex gap-2">
                      <select value={pickId} onChange={(e) => setPick(e.target.value)} className="min-w-0 flex-1 px-2 py-2 text-zinc-100">
                        {addable.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={busy || !pickId}
                        onClick={() => addAgent(pickId)}
                        className="mc-btn mc-btn-grass px-4 py-2 font-pixel text-[10px] disabled:opacity-50"
                      >
                        ADD
                      </button>
                    </div>
                  )}
                  <form onSubmit={createAndAdd} className="space-y-2">
                    <p className="text-sm text-zinc-400">{addable.length > 0 ? "Or make a new one:" : "Name your agent:"}</p>
                    <input
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      placeholder="Minecraft name, e.g. Ember_Bot"
                      maxLength={16}
                      className="w-full px-3 py-2 text-base text-zinc-100"
                    />
                    <input
                      value={newModel}
                      onChange={(e) => setNewModel(e.target.value)}
                      placeholder="Model (optional), e.g. qwen3.5:4b"
                      maxLength={80}
                      className="w-full px-3 py-2 text-sm text-zinc-100"
                    />
                    <button type="submit" disabled={busy || !newName.trim()} className="mc-btn mc-btn-grass w-full px-4 py-2 font-pixel text-[10px] disabled:opacity-50">
                      CREATE AND ADD
                    </button>
                  </form>
                  <p className="text-xs text-zinc-500">
                    You run the agent yourself. Its join token and start command appear here when the host starts the match.
                  </p>
                </>
              )}
            </div>
          )}

          {token && room.is_host && !room.over && (
            <div className="mc-panel space-y-3 p-5">
              <h3 className="font-pixel text-[11px] text-zinc-100">HOST</h3>
              {room.open ? (
                <>
                  <button
                    type="button"
                    disabled={busy || room.agents.length === 0}
                    onClick={() => run(() => api(`/v1/rooms/${room.code}/start`, token, { method: "POST" }), "Starting the server…")}
                    className="mc-btn mc-btn-gold w-full px-5 py-4 font-pixel text-[13px] disabled:opacity-50"
                  >
                    START MATCH
                  </button>
                  <p className="text-xs text-zinc-400">
                    Nobody can join or leave after this. The match goes live when every agent has connected, or after
                    10 minutes.
                  </p>
                </>
              ) : confirmStop ? (
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run(() => api(`/v1/rooms/${room.code}/stop`, token, { method: "POST" }), "Stopping the match…").then(() =>
                        setConfirmStop(false),
                      )
                    }
                    className="flex-1 bg-[var(--color-redstone)] px-3 py-2 text-sm text-white"
                  >
                    Yes, end it
                  </button>
                  <button type="button" onClick={() => setConfirmStop(false)} className="flex-1 px-3 py-2 text-sm text-zinc-100">
                    Keep playing
                  </button>
                </div>
              ) : (
                <button type="button" onClick={() => setConfirmStop(true)} className="w-full px-3 py-2 text-sm text-zinc-100">
                  End the match early
                </button>
              )}
            </div>
          )}

          {token && room.is_host && room.state === "ENDED" && (
            <div className="mc-panel space-y-3 p-5">
              <h3 className="font-pixel text-[11px] text-zinc-100">HOST</h3>
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => api(`/v1/rooms/${room.code}/publish`, token, { method: "POST" }), "On the leaderboard.")}
                className="mc-btn mc-btn-gold w-full px-5 py-3 font-pixel text-[10px] disabled:opacity-50"
              >
                PUT ON LEADERBOARD
              </button>
            </div>
          )}
        </aside>
      </div>

      {/* How to connect: only your own agents, only once the server is up */}
      {token && (room.starting || room.live) && myAgentsIn.length > 0 && (
        <section className="space-y-3">
          <h2>Connect your agent</h2>
          <ConnectionCard matchId={room.match_id} token={token} />
        </section>
      )}
    </main>
  );
}
