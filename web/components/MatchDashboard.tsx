"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL, GATEWAY_URL, GATEWAY_WS, formatClock } from "@/lib/api";
import { extractKeyMoments, reduceSnapshotAt } from "@/lib/replay";
import { CameraAvailability, MatchSnapshot, ReplayBundle } from "@/lib/types";
import { AgentCamera, CameraMode } from "./AgentCamera";
import { AgentInspector } from "./AgentInspector";
import { LiveMap } from "./LiveMap";
import { ProofBadge } from "./ProofBadge";
import { ReplayBar } from "./ReplayBar";
import { BlockAvatar, Hearts, MILESTONE_ICON, MilestoneIcons, PixelIcon, RankBadge, XpBar } from "./pixel";

const PHASE_STYLES: Record<string, string> = {
  LOBBY: "bg-zinc-700 text-zinc-100",
  COUNTDOWN: "bg-[var(--color-gold)] text-black",
  LIVE: "bg-[var(--color-redstone)] text-white",
  PODIUM: "bg-[var(--color-amethyst)] text-white",
  ENDED: "bg-[#3a6fb0] text-white",
  PUBLISHED: "bg-[var(--color-grass)] text-white",
  DISPUTED: "bg-[var(--color-redstone)] text-white",
};

function formatFeedText(type: string, agentName: string, data: Record<string, unknown>): string {
  switch (type) {
    case "match.phase":
      return `Match phase → ${String(data.phase ?? "")}${data.reason ? ` (${data.reason})` : ""}`;
    case "milestone.reached":
      return `${agentName} reached ${String(data.milestone ?? "").replaceAll("_", " ")}`;
    case "agent.death":
      return `${agentName} died${data.killer ? ` (killed by ${data.killer})` : ""}`;
    case "entity.kill":
      return `${agentName} killed ${String(data.victim ?? "mob")}`;
    case "dragon.lethal_hit":
      return `Dragon kill [${String(data.status ?? "")}] by ${agentName || "unknown"}`;
    case "dragon.crystal_destroyed":
      return `${agentName || "Unknown"} destroyed an End Crystal`;
    case "rule.violation":
      return `Rule violation (${String(data.rule ?? "")}) by ${agentName || "unregistered"}`;
    case "chat.message":
      return `${agentName}: "${String(data.text ?? "")}"`;
    case "agent.join":
      return `${agentName} connected`;
    case "agent.leave":
      return `${agentName} disconnected (${String(data.reason ?? "")})`;
    default:
      return `${type} ${agentName ? `(${agentName})` : ""}`.trim();
  }
}

export function MatchDashboard({ matchId }: { matchId: string }) {
  const [liveSnapshot, setLiveSnapshot] = useState<MatchSnapshot | null>(null);
  const [wsStatus, setWsStatus] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Slice 4C Replay state
  const [mode, setMode] = useState<"live" | "replay">("live");
  const [replayBundle, setReplayBundle] = useState<ReplayBundle | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(5);

  const retryRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The agent camera: live in Open matches, off in live Sealed ones (their spectators are kept behind).
  const [camera, setCamera] = useState<CameraAvailability | null>(null);
  // ?watch=<agent_id>[&view=first] opens a match straight onto one agent's camera.
  const [watching, setWatchingState] = useState<{ agentId: string; mode: CameraMode } | null>(() => {
    if (typeof window === "undefined") return null;
    const q = new URLSearchParams(window.location.search);
    const agentId = q.get("watch");
    return agentId ? { agentId, mode: q.get("view") === "first" ? "first" : "third" } : null;
  });
  const cameraRef = useRef<HTMLDivElement | null>(null);
  const setWatching = (w: { agentId: string; mode: CameraMode } | null) => {
    setWatchingState(w);
    if (w) {
      // Keep the link shareable, and bring the camera into view.
      const q = new URLSearchParams(window.location.search);
      q.set("watch", w.agentId);
      q.set("view", w.mode);
      window.history.replaceState(null, "", `${window.location.pathname}?${q.toString()}`);
      setTimeout(() => cameraRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    } else {
      window.history.replaceState(null, "", window.location.pathname);
    }
  };
  useEffect(() => {
    let active = true;
    const load = () =>
      fetch(`${API_URL}/v1/matches/${matchId}/camera`)
        .then((r) => (r.ok ? r.json() : null))
        .then((c: CameraAvailability | null) => {
          if (active) setCamera(c);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [matchId]);

  // A shared ?watch= link lands on the camera once it can be shown.
  const scrolledToCamera = useRef(false);
  useEffect(() => {
    if (watching && camera?.available && !scrolledToCamera.current) {
      scrolledToCamera.current = true;
      setTimeout(() => cameraRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 600);
    }
  }, [watching, camera?.available]);

  useEffect(() => {
    let active = true;
    let socket: WebSocket | null = null;

    fetch(`${GATEWAY_URL}/v1/live/${matchId}/snapshot`)
      .then((r) => {
        if (!r.ok) throw new Error(`Snapshot HTTP ${r.status}`);
        return r.json();
      })
      .then((data: MatchSnapshot) => {
        if (active) setLiveSnapshot(data);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });

    const connect = () => {
      if (!active) return;
      setWsStatus((prev) => (prev === "connecting" ? "connecting" : "reconnecting"));
      socket = new WebSocket(`${GATEWAY_WS}/ws/matches/${matchId}`);

      socket.onopen = () => {
        if (active) {
          setWsStatus("live");
          setError(null);
        }
      };

      socket.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "snapshot" && active) {
            setLiveSnapshot(msg as MatchSnapshot);
          }
        } catch {
          // ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (!active) return;
        setWsStatus("reconnecting");
        retryRef.current = setTimeout(connect, 2000);
      };
    };

    connect();
    return () => {
      active = false;
      if (retryRef.current) clearTimeout(retryRef.current);
      socket?.close();
    };
  }, [matchId]);

  const enterReplayMode = async () => {
    setMode("replay");
    if (replayBundle) return;
    setReplayLoading(true);
    try {
      const res = await fetch(`${API_URL}/v1/matches/${matchId}/replay`);
      if (!res.ok) throw new Error(`Replay HTTP ${res.status}`);
      const bundle: ReplayBundle = await res.json();
      setReplayBundle(bundle);
      setCursor(Math.max(0, bundle.events.length - 1));
    } catch (e) {
      setError(String(e));
      setMode("live");
    } finally {
      setReplayLoading(false);
    }
  };

  useEffect(() => {
    if (mode !== "replay" || !playing || !replayBundle) return;
    const maxIdx = Math.max(0, replayBundle.events.length - 1);
    const intervalMs = Math.max(25, Math.round(500 / speed));
    const id = setInterval(() => {
      setCursor((prev) => {
        if (prev >= maxIdx) {
          setPlaying(false);
          return maxIdx;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => clearInterval(id);
  }, [mode, playing, speed, replayBundle]);

  const keyMoments = useMemo(
    () => (replayBundle ? extractKeyMoments(replayBundle) : []),
    [replayBundle]
  );

  const replaySnapshot = useMemo(
    () => (mode === "replay" && replayBundle ? reduceSnapshotAt(replayBundle, cursor) : null),
    [mode, replayBundle, cursor]
  );

  const snapshot = mode === "replay" && replaySnapshot ? replaySnapshot : liveSnapshot;

  if (error && !snapshot) {
    return (
      <div className="mx-auto max-w-4xl p-8 text-zinc-200">
        <p className="rounded-lg border border-red-800 bg-red-950/40 p-4 text-sm text-red-300">
          Could not load match {matchId}: {error}
        </p>
        <Link href="/" className="mt-4 inline-block text-sm text-emerald-400 hover:underline">
          ← Back to matches
        </Link>
      </div>
    );
  }

  if (!snapshot) {
    return <div className="p-8 text-center text-sm text-zinc-400">Connecting to live gateway...</div>;
  }

  const nameById = new Map(snapshot.agents.map((a) => [a.agent_id, a.name]));
  const selectedAgent = snapshot.agents.find((a) => a.agent_id === selectedAgentId) ?? null;
  const canWatch = mode === "live" && !!camera?.available && !!camera.url;
  const cameraNote = canWatch
    ? null
    : camera?.reason === "sealed"
      ? "The camera is off while a Sealed match is live."
      : "The camera works while the match is running.";
  const watchedAgent = watching ? snapshot.agents.find((a) => a.agent_id === watching.agentId) ?? null : null;
  const dragonPct = Math.max(
    0,
    Math.min(100, (snapshot.dragon.health / (snapshot.dragon.max_health || 200)) * 100)
  );

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6 text-zinc-100">
      {/* Header bar */}
      <header className="mc-panel flex flex-wrap items-center justify-between gap-4 p-4">
        <div>
          <Link href="/" className="text-sm text-zinc-400 hover:text-zinc-100">
            ← All matches
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="font-mono text-2xl" style={{ fontFamily: "var(--font-mono)", textShadow: "2px 2px 0 #000" }}>
              {snapshot.match_id}
            </h1>
            <span
              className={`border-2 border-black px-2 py-1 font-pixel text-[9px] ${
                PHASE_STYLES[snapshot.phase] ?? "bg-zinc-700 text-zinc-100"
              }`}
            >
              {snapshot.phase}
            </span>
            <ProofBadge matchId={matchId} phase={liveSnapshot?.phase ?? snapshot.phase} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-6">
          <div className="flex text-sm">
            <button
              onClick={() => {
                setPlaying(false);
                setMode("live");
              }}
              className={`px-4 py-1.5 ${mode === "live" ? "mc-btn-grass" : "text-zinc-300"}`}
            >
              Live
            </button>
            <button
              onClick={enterReplayMode}
              className={`px-4 py-1.5 ${mode === "replay" ? "bg-[var(--color-amethyst)] text-white" : "text-zinc-300"}`}
            >
              {replayLoading ? "Loading..." : "Replay"}
            </button>
          </div>
          <div className="text-right">
            <span className="block text-[11px] uppercase tracking-wider text-zinc-400">Match clock</span>
            <span className="font-mono text-3xl leading-none text-[var(--color-gold)]" style={{ textShadow: "2px 2px 0 #000" }}>
              {formatClock(snapshot.elapsed_ms)}
            </span>
          </div>
          <div className="text-right">
            <span className="block text-[11px] uppercase tracking-wider text-zinc-400">Tick / event</span>
            <span className="font-mono text-xl leading-none text-zinc-200">
              {snapshot.tick} / #{snapshot.last_seq}
            </span>
          </div>
          {mode === "live" && ["CONNECTED", "COUNTDOWN", "LIVE", "PODIUM"].includes(snapshot.phase) && (
            <div className="flex items-center gap-2" title={`feed ${wsStatus}`}>
              <span className={wsStatus === "live" ? "mc-live-dot inline-block" : "inline-block h-[10px] w-[10px] bg-[var(--color-gold)]"} />
              <span className="font-pixel text-[9px] text-zinc-200">{wsStatus === "live" ? "LIVE" : "..."}</span>
            </div>
          )}
        </div>
      </header>

      {/* Replay Scrubber Bar */}
      {mode === "replay" && replayBundle && (
        <ReplayBar
          total={replayBundle.events.length}
          cursor={cursor}
          playing={playing}
          speed={speed}
          moments={keyMoments}
          onCursorChange={(idx) => {
            setPlaying(false);
            setCursor(idx);
          }}
          onTogglePlay={() => {
            const maxIdx = Math.max(0, replayBundle.events.length - 1);
            if (!playing && cursor >= maxIdx) setCursor(0);
            setPlaying((p) => !p);
          }}
          onSpeedChange={setSpeed}
        />
      )}

      {/* Ender Dragon boss bar */}
      <section className="mc-panel px-6 py-4 text-center">
        <div className="flex flex-wrap items-center justify-center gap-3">
          <PixelIcon name="dragon" size={22} />
          <span className="font-pixel text-[11px] text-[#e7c6ff]" style={{ textShadow: "2px 2px 0 #000" }}>
            ENDER DRAGON
          </span>
          {snapshot.dragon.phase && (
            <span className="border-2 border-black bg-[#2a1640] px-2 py-0.5 font-mono text-sm text-[#d3a6ff]">
              {snapshot.dragon.phase}
            </span>
          )}
        </div>
        <div className="mx-auto mt-3 h-[14px] max-w-3xl border-2 border-black bg-[#2a1640]">
          <div
            className="h-full transition-all duration-300"
            style={{
              width: `${dragonPct}%`,
              background: "repeating-linear-gradient(90deg, #e05cf0 0 18px, #c03ad6 18px 20px)",
              boxShadow: "inset 0 3px 0 rgba(255,255,255,.35)",
            }}
          />
        </div>
        <div className="mt-2 flex flex-wrap justify-center gap-6 font-mono text-lg text-zinc-300">
          <span>{snapshot.dragon.health.toFixed(0)} / {snapshot.dragon.max_health} HP</span>
          <span>Crystals broken: {snapshot.dragon.crystals_destroyed}</span>
          <span>Verified kills: {snapshot.verified_kills}</span>
        </div>
      </section>

      {/* Players: the standings, and one click to watch any of them */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2>{mode === "replay" ? "Players (replay)" : "Players"}</h2>
          <span className="text-sm text-zinc-400">
            {canWatch ? "Press WATCH to see the game through an agent's eyes" : cameraNote}
          </span>
        </div>
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {snapshot.agents.map((a, idx) => {
            const isWatched = watching?.agentId === a.agent_id && canWatch;
            return (
              <div
                key={a.agent_id}
                className={`mc-panel p-4 ${isWatched ? "outline outline-4 outline-[var(--color-xp)]" : ""}`}
              >
                <div className="flex items-start gap-3">
                  <RankBadge rank={a.rank} />
                  <BlockAvatar name={a.name} index={idx} size={44} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={`inline-block h-[8px] w-[8px] ${a.online ? "bg-[var(--color-xp)]" : "bg-zinc-600"}`} />
                      <span className="truncate text-lg leading-tight text-white">{a.name}</span>
                      {a.kill_tick !== null && (
                        <span className="border-2 border-black bg-[var(--color-amethyst)] px-1.5 font-pixel text-[8px]">KILL</span>
                      )}
                    </div>
                    {a.model_declared && <p className="truncate text-xs text-zinc-400">{a.model_declared}</p>}
                  </div>
                </div>
                <div className="mt-3 space-y-2">
                  {a.dead ? (
                    <span className="flex items-center gap-2 font-pixel text-[9px] text-[var(--color-redstone)]">
                      <PixelIcon name="skull" size={14} /> RESPAWNING
                    </span>
                  ) : (
                    <Hearts health={a.health} />
                  )}
                  <XpBar milestones={a.milestones} />
                  <div className="flex items-center justify-between gap-2">
                    <MilestoneIcons milestones={a.milestones} size={15} />
                    <span className="flex items-center gap-1 font-mono text-lg text-zinc-400" title="deaths">
                      <PixelIcon name="skull" size={12} /> {a.deaths}
                    </span>
                  </div>
                </div>
                <div className="mt-4 flex gap-2">
                  {canWatch && a.online ? (
                    <button
                      onClick={() => setWatching({ agentId: a.agent_id, mode: watching?.mode ?? "third" })}
                      className={`flex flex-1 items-center justify-center gap-2 py-2.5 font-pixel text-[10px] ${
                        isWatched ? "mc-btn-gold" : "mc-btn-grass"
                      }`}
                    >
                      <PixelIcon name="play" size={10} /> {isWatched ? "WATCHING" : "WATCH"}
                    </button>
                  ) : (
                    <span className="flex flex-1 items-center justify-center border-2 border-black bg-zinc-900 py-2.5 text-sm text-zinc-500">
                      {a.online || !canWatch ? "Camera off" : "Offline"}
                    </span>
                  )}
                  <button onClick={() => setSelectedAgentId(a.agent_id)} className="px-4 py-2.5 text-sm text-zinc-100">
                    Stats
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {canWatch && watching && watchedAgent && (
        <div ref={cameraRef}>
          <AgentCamera
            camUrl={camera!.url!}
            matchId={matchId}
            agentId={watchedAgent.agent_id}
            agentName={watchedAgent.name}
            mode={watching.mode}
            onMode={(m) => setWatching({ agentId: watchedAgent.agent_id, mode: m })}
            onClose={() => setWatching(null)}
          />
        </div>
      )}

      {/* Feed and map */}
      <div className="grid gap-6 lg:grid-cols-12">
        <div className="mc-panel p-4 lg:col-span-6">
          <h2 className="mb-3">Event feed</h2>
          <div className="max-h-[30rem] space-y-1.5 overflow-y-auto pr-1">
            {[...snapshot.feed].reverse().map((e) => {
              const agentName = e.agent_id ? (nameById.get(e.agent_id) ?? e.agent_id) : "";
              const text = formatFeedText(e.type, agentName, e.data);
              if (e.type === "milestone.reached") {
                const key = String(e.data.milestone ?? "");
                return (
                  <div key={e.seq} className="mc-advancement flex items-center gap-3 px-3 py-2">
                    <span className="mc-slot flex h-9 w-9 shrink-0 items-center justify-center">
                      <PixelIcon name={MILESTONE_ICON[key] ?? "trophy"} size={20} />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm text-[var(--color-gold)]">Advancement made!</p>
                      <p className="truncate text-sm text-white">{text}</p>
                    </div>
                    <span className="ml-auto shrink-0 font-mono text-sm text-zinc-500">t:{e.tick}</span>
                  </div>
                );
              }
              const icon =
                e.type === "agent.death" ? "skull" : e.type === "entity.kill" ? "sword" : e.type.startsWith("dragon") ? "dragon" : null;
              const color =
                e.type === "rule.violation"
                  ? "text-[var(--color-gold)]"
                  : e.type === "agent.death"
                    ? "text-[#ff8a80]"
                    : e.type.startsWith("dragon")
                      ? "text-[#e7c6ff]"
                      : "text-zinc-200";
              return (
                <div key={e.seq} className="flex items-center gap-3 border-b-2 border-black/40 px-2 py-1.5">
                  <span className="flex w-5 justify-center">{icon && <PixelIcon name={icon} size={14} />}</span>
                  <span className={`text-sm ${color}`}>{text}</span>
                  <span className="ml-auto shrink-0 font-mono text-sm text-zinc-500">t:{e.tick}</span>
                </div>
              );
            })}
            {snapshot.feed.length === 0 && <p className="text-zinc-500">Waiting for the referee...</p>}
          </div>
        </div>

        <div className="lg:col-span-6">
          <LiveMap
            agents={snapshot.agents}
            selectedId={selectedAgentId}
            onSelect={setSelectedAgentId}
            matchId={matchId}
          />
        </div>
      </div>

      {/* Slide-over Agent Inspector Drawer */}
      <AgentInspector
        matchId={matchId}
        agent={selectedAgent}
        onClose={() => setSelectedAgentId(null)}
        cameraNote={cameraNote}
        onWatch={
          canWatch && selectedAgent?.online
            ? (m) => {
                setWatching({ agentId: selectedAgent.agent_id, mode: m });
                setSelectedAgentId(null);
              }
            : undefined
        }
      />
    </div>
  );
}
