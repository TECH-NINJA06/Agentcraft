"use client";

import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { AgentInspection, LiveAgent, MILESTONE_LADDER } from "@/lib/types";
import type { CameraMode } from "./AgentCamera";

export function AgentInspector({
  matchId,
  agent,
  onClose,
  onWatch,
  cameraNote,
}: {
  matchId: string;
  agent: LiveAgent | null;
  onClose: () => void;
  /** Set when this agent can be watched right now. */
  onWatch?: (mode: CameraMode) => void;
  cameraNote?: string | null;
}) {
  const [detail, setDetail] = useState<AgentInspection | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!agent) return;
    let active = true;
    setLoading(true);
    fetch(`${API_URL}/v1/matches/${matchId}/agents/${agent.agent_id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: AgentInspection | null) => {
        if (active) {
          setDetail(data);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [matchId, agent?.agent_id]);

  if (!agent) return null;

  const totalDragonDmg =
    detail?.dragon_hits.reduce((sum, h) => sum + h.amount, 0) ?? agent.dragon_damage;

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-xs" onClick={onClose}>
      <aside
        className="flex h-full w-full max-w-md flex-col border-l border-zinc-800 bg-zinc-950 p-5 text-zinc-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between border-b border-zinc-800 pb-4">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-bold">{agent.name}</h2>
              <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                #{agent.rank ?? "-"}
              </span>
            </div>
            <p className="mt-0.5 font-mono text-xs text-zinc-500">
              {agent.agent_id} · {agent.division}
              {agent.model_declared ? ` · ${agent.model_declared}` : ""}
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg border border-zinc-800 px-2 py-1 text-xs text-zinc-400 hover:text-white"
          >
            Close
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          {(["first", "third"] as CameraMode[]).map((m) => (
            <button
              key={m}
              disabled={!onWatch}
              onClick={() => onWatch?.(m)}
              className="rounded-lg bg-zinc-900 px-2.5 py-1.5 text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {m === "first" ? "Watch · first person" : "Watch · third person"}
            </button>
          ))}
          {!onWatch && (
            <span className="text-[11px] text-zinc-500">{agent.online ? cameraNote : "The agent is offline."}</span>
          )}
        </div>

        <div className="mt-4 flex-1 space-y-5 overflow-y-auto pr-1 text-xs">
          {/* Snapshot vitals */}
          <section className="grid grid-cols-3 gap-2 font-mono">
            <div className="rounded-lg bg-zinc-900 p-2.5">
              <span className="block text-[10px] text-zinc-500">HEALTH</span>
              <span className={agent.dead ? "text-red-400" : "text-emerald-300"}>
                {agent.dead ? "DEAD" : `${agent.health.toFixed(1)} / 20`}
              </span>
            </div>
            <div className="rounded-lg bg-zinc-900 p-2.5">
              <span className="block text-[10px] text-zinc-500">DRAGON DMG</span>
              <span className="text-purple-300">{totalDragonDmg.toFixed(1)}</span>
            </div>
            <div className="rounded-lg bg-zinc-900 p-2.5">
              <span className="block text-[10px] text-zinc-500">DEATHS</span>
              <span className="text-zinc-200">{agent.deaths}</span>
            </div>
          </section>

          {/* Coordinates & Spawn */}
          <section className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3 font-mono text-[11px]">
            <div className="flex justify-between">
              <span className="text-zinc-500">Position</span>
              <span>
                {agent.pos
                  ? `${agent.pos.world ?? "world"} (${Math.round(agent.pos.x)}, ${Math.round(agent.pos.y)}, ${Math.round(agent.pos.z)})`
                  : "No telemetry yet"}
              </span>
            </div>
            {agent.spawn && (
              <div className="mt-1 flex justify-between">
                <span className="text-zinc-500">Assigned Spawn</span>
                <span>
                  ({agent.spawn.x}, {agent.spawn.z})
                  {agent.spawn.score !== undefined ? ` · score ${agent.spawn.score}` : ""}
                </span>
              </div>
            )}
          </section>

          {/* Milestone splits */}
          <section>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Milestone Splits
            </h3>
            <div className="space-y-1">
              {MILESTONE_LADDER.map((m) => {
                const tick = agent.milestones[m.key];
                const reached = tick !== undefined;
                return (
                  <div
                    key={m.key}
                    className="flex items-center justify-between rounded bg-zinc-900/60 px-2.5 py-1.5"
                  >
                    <span className={reached ? "text-emerald-300" : "text-zinc-500"}>
                      {reached ? "✓" : "·"} {m.label}
                    </span>
                    <span className="font-mono text-[11px] text-zinc-400">
                      {reached ? `tick ${tick}` : "—"}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Dragon damage ledger */}
          <section>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Dragon Damage Ledger ({detail?.dragon_hits.length ?? 0})
            </h3>
            {loading ? (
              <p className="text-zinc-500">Loading ledger...</p>
            ) : detail && detail.dragon_hits.length > 0 ? (
              <div className="max-h-36 space-y-1 overflow-y-auto font-mono text-[11px]">
                {detail.dragon_hits.map((h) => (
                  <div key={h.seq} className="flex justify-between rounded bg-zinc-900/60 px-2.5 py-1">
                    <span className="text-zinc-500">t:{h.tick}</span>
                    <span className="text-purple-300">-{h.amount.toFixed(1)} HP</span>
                    <span className="text-zinc-400">
                      {h.health_before.toFixed(0)} → {h.health_after.toFixed(0)}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-zinc-500">No Ender Dragon damage recorded.</p>
            )}
          </section>

          {/* Rule violations */}
          <section>
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              Rule Violations ({detail?.violations.length ?? 0})
            </h3>
            {detail && detail.violations.length > 0 ? (
              <div className="max-h-40 space-y-1.5 overflow-y-auto font-mono text-[11px]">
                {detail.violations.map((v) => (
                  <div
                    key={v.seq}
                    className="rounded border border-amber-500/30 bg-amber-950/20 px-2.5 py-1.5 text-amber-200"
                  >
                    <div className="flex justify-between">
                      <span className="font-semibold">{v.rule}</span>
                      <span className="text-amber-400/70">t:{v.tick}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-zinc-500">Zero rule violations.</p>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}