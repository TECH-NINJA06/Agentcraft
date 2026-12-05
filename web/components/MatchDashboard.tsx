"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL, GATEWAY_URL, GATEWAY_WS, formatClock } from "@/lib/api";
import { extractKeyMoments, reduceSnapshotAt } from "@/lib/replay";
import { CameraAvailability, MILESTONE_LADDER, MatchSnapshot, ReplayBundle } from "@/lib/types";
import { AgentCamera, CameraMode } from "./AgentCamera";
import { AgentInspector } from "./AgentInspector";
import { LiveMap } from "./LiveMap";
import { ProofBadge } from "./ProofBadge";
import { ReplayBar } from "./ReplayBar";

const PHASE_STYLES: Record<string, string> = {
  LOBBY: "bg-zinc-800 text-zinc-200",
  COUNTDOWN: "bg-amber-500/20 text-amber-300 border border-amber-500/40",
  LIVE: "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40",
  PODIUM: "bg-purple-500/20 text-purple-300 border border-purple-500/40",
  ENDED: "bg-sky-500/20 text-sky-300 border border-sky-500/40",
  PUBLISHED: "bg-sky-500/20 text-sky-300 border border-sky-500/40",
  DISPUTED: "bg-red-500/20 text-red-300 border border-red-500/40",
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
  const [watching, setWatching] = useState<{ agentId: string; mode: CameraMode } | null>(null);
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
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-950 p-4">
        <div>
          <Link href="/" className="text-xs text-zinc-400 hover:text-zinc-200">
            ← Arena Overview
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <h1 className="font-mono text-xl font-bold">{snapshot.match_id}</h1>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                PHASE_STYLES[snapshot.phase] ?? "bg-zinc-800 text-zinc-300"
              }`}
            >
              {snapshot.phase}
            </span>
            <ProofBadge matchId={matchId} phase={liveSnapshot?.phase ?? snapshot.phase} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-5 font-mono text-sm">
          {/* Live / Replay Mode Toggle */}
          <div className="flex rounded-lg bg-zinc-900 p-1 text-xs">
            <button
              onClick={() => {
                setPlaying(false);
                setMode("live");
              }}
              className={`rounded-md px-3 py-1 font-sans font-medium transition ${
                mode === "live" ? "bg-emerald-600 text-white" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Live
            </button>
            <button
              onClick={enterReplayMode}
              className={`rounded-md px-3 py-1 font-sans font-medium transition ${
                mode === "replay" ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {replayLoading ? "Loading..." : "Replay"}
            </button>
          </div>

          <div>
            <span className="block text-[10px] uppercase text-zinc-500">Match Clock</span>
            <span className="text-base font-semibold">{formatClock(snapshot.elapsed_ms)}</span>
          </div>
          <div>
            <span className="block text-[10px] uppercase text-zinc-500">Tick / Seq</span>
            <span>
              {snapshot.tick} / #{snapshot.last_seq}
            </span>
          </div>
          {mode === "live" && (
            <div className="flex items-center gap-2">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  wsStatus === "live" ? "bg-emerald-400" : "bg-amber-400 animate-pulse"
                }`}
              />
              <span className="text-xs uppercase text-zinc-400">{wsStatus} (1 Hz)</span>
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

      {/* Ender Dragon Boss Bar */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
        <div className="mb-2 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold uppercase tracking-wider text-purple-300">
              Ender Dragon
            </span>
            {snapshot.dragon.phase && (
              <span className="rounded bg-purple-950 px-2 py-0.5 font-mono text-[11px] text-purple-300">
                {snapshot.dragon.phase}
              </span>
            )}
          </div>
          <div className="flex gap-4 font-mono text-zinc-400">
            <span>Crystals broken: {snapshot.dragon.crystals_destroyed}</span>
            <span>Verified kills: {snapshot.verified_kills}</span>
            <span className="font-semibold text-purple-200">
              {snapshot.dragon.health.toFixed(1)} / {snapshot.dragon.max_health} HP
            </span>
          </div>
        </div>
        <div className="h-3 w-full overflow-hidden rounded-full bg-zinc-900">
          <div
            className="h-full bg-gradient-to-r from-purple-600 to-fuchsia-400 transition-all duration-300"
            style={{ width: `${dragonPct}%` }}
          />
        </div>
      </section>

      {canWatch && watching && watchedAgent && (
        <AgentCamera
          camUrl={camera!.url!}
          matchId={matchId}
          agentId={watchedAgent.agent_id}
          agentName={watchedAgent.name}
          mode={watching.mode}
          onMode={(m) => setWatching({ agentId: watchedAgent.agent_id, mode: m })}
          onClose={() => setWatching(null)}
        />
      )}

      {/* Main grid */}
      <div className="grid gap-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-7">
          <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
                {mode === "replay" ? "Replay Standings" : "Live Standings"} & Milestone Ladder
              </h2>
              <span className="text-[11px] text-zinc-500">Click an agent to inspect</span>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-zinc-800 text-zinc-400">
                <tr>
                  <th className="py-2 pr-2">#</th>
                  <th className="py-2 pr-3">Agent</th>
                  <th className="py-2 pr-3">HP</th>
                  <th className="py-2 pr-3">Ladder Progress</th>
                  <th className="py-2 pr-2 text-right">Dragon Dmg</th>
                  <th className="py-2 text-right">Deaths</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {snapshot.agents.map((a) => {
                  const selected = a.agent_id === selectedAgentId;
                  return (
                    <tr
                      key={a.agent_id}
                      onClick={() => setSelectedAgentId(a.agent_id)}
                      className={`cursor-pointer transition hover:bg-zinc-900/60 ${
                        selected ? "bg-zinc-900" : ""
                      }`}
                    >
                      <td className="py-2.5 pr-2 font-mono font-bold text-zinc-300">
                        {a.rank ?? "-"}
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              a.online ? "bg-emerald-400" : "bg-zinc-600"
                            }`}
                          />
                          <span className="font-medium text-zinc-100">{a.name}</span>
                          {canWatch && a.online && (
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                setWatching({ agentId: a.agent_id, mode: watching?.mode ?? "third" });
                              }}
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                watching?.agentId === a.agent_id
                                  ? "bg-red-500/30 text-red-200"
                                  : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                              }`}
                              title="Watch this agent (first or third person)"
                            >
                              {watching?.agentId === a.agent_id ? "WATCHING" : "WATCH"}
                            </button>
                          )}
                          {a.kill_tick !== null && (
                            <span className="rounded bg-purple-600/30 px-1.5 py-0.5 text-[10px] font-bold text-purple-200">
                              KILL
                            </span>
                          )}
                        </div>
                        {a.model_declared && (
                          <span className="text-[10px] text-zinc-500">{a.model_declared}</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 font-mono">
                        <span className={a.dead ? "text-red-400" : "text-emerald-300"}>
                          {a.dead ? "DEAD" : `${a.health.toFixed(1)}`}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3">
                        <div className="flex gap-1" title={a.highest_milestone ?? "none"}>
                          {MILESTONE_LADDER.map((m) => {
                            const reached = m.key in a.milestones;
                            return (
                              <span
                                key={m.key}
                                title={`${m.label}${reached ? ` (tick ${a.milestones[m.key]})` : ""}`}
                                className={`h-2.5 w-3.5 rounded-sm ${
                                  reached ? "bg-emerald-500" : "bg-zinc-800"
                                }`}
                              />
                            );
                          })}
                        </div>
                      </td>
                      <td className="py-2.5 pr-2 text-right font-mono text-purple-300">
                        {a.dragon_damage.toFixed(1)}
                      </td>
                      <td className="py-2.5 text-right font-mono text-zinc-400">{a.deaths}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
              Verified Event Feed
            </h2>
            <div className="max-h-72 space-y-1.5 overflow-y-auto font-mono text-xs">
              {[...snapshot.feed].reverse().map((e) => {
                const agentName = e.agent_id ? (nameById.get(e.agent_id) ?? e.agent_id) : "";
                const highlight =
                  e.type === "rule.violation"
                    ? "text-amber-300"
                    : e.type === "dragon.lethal_hit"
                      ? "text-purple-300 font-semibold"
                      : e.type === "milestone.reached"
                        ? "text-emerald-300"
                        : "text-zinc-300";
                return (
                  <div
                    key={e.seq}
                    className="flex items-baseline gap-3 rounded bg-zinc-900/50 px-2.5 py-1.5"
                  >
                    <span className="shrink-0 text-[10px] text-zinc-500">t:{e.tick}</span>
                    <span className={highlight}>{formatFeedText(e.type, agentName, e.data)}</span>
                  </div>
                );
              })}
              {snapshot.feed.length === 0 && (
                <p className="text-zinc-500">Waiting for referee events...</p>
              )}
            </div>
          </div>
        </div>

        <div className="lg:col-span-5">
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