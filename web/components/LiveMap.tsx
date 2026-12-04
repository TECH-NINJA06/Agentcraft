"use client";

import { useMemo, useState } from "react";
import { LiveAgent } from "@/lib/types";
import { normalizeDimension } from "@/lib/api";

const COLORS = [
  "#38bdf8", "#f472b6", "#4ade80", "#facc15",
  "#c084fc", "#fb923c", "#2dd4bf", "#f87171",
];

type Dim = "overworld" | "nether" | "end";

export function LiveMap({
  agents,
  selectedId,
  onSelect,
}: {
  agents: LiveAgent[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [dim, setDim] = useState<Dim>("overworld");

  const points = useMemo(() => {
    return agents
      .map((a, idx) => {
        const pos = a.pos
          ? { x: a.pos.x, z: a.pos.z, dim: normalizeDimension(a.pos.world ?? a.pos.dim) }
          : a.spawn
            ? { x: a.spawn.x, z: a.spawn.z, dim: "overworld" as Dim }
            : null;
        return { agent: a, color: COLORS[idx % COLORS.length], pos };
      })
      .filter((p) => p.pos && p.pos.dim === dim);
  }, [agents, dim]);

  const bounds = useMemo(() => {
    const coords = points.map((p) => p.pos!);
    const maxAbs = coords.reduce(
      (acc, c) => Math.max(acc, Math.abs(c.x), Math.abs(c.z)),
      dim === "end" ? 120 : 300
    );
    return Math.ceil((maxAbs * 1.2) / 50) * 50;
  }, [points, dim]);

  const toSvg = (v: number) => 200 + (v / bounds) * 180;

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
          2D Tactical Map
        </h2>
        <div className="flex gap-1 rounded-lg bg-zinc-900 p-1 text-xs">
          {(["overworld", "nether", "end"] as Dim[]).map((d) => (
            <button
              key={d}
              onClick={() => setDim(d)}
              className={`rounded-md px-2.5 py-1 capitalize transition ${
                dim === d
                  ? "bg-emerald-600 font-medium text-white"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {d}
            </button>
          ))}
        </div>
      </div>

      <svg viewBox="0 0 400 400" className="aspect-square w-full rounded-lg bg-zinc-900/70">
        {/* Coordinate grid */}
        {[-0.5, 0, 0.5].map((f) => {
          const pos = 200 + f * 180;
          return (
            <g key={f}>
              <line x1={pos} y1={20} x2={pos} y2={380} stroke="#27272a" strokeWidth={f === 0 ? 1.5 : 1} />
              <line x1={20} y1={pos} x2={380} y2={pos} stroke="#27272a" strokeWidth={f === 0 ? 1.5 : 1} />
            </g>
          );
        })}

        {/* Origin / End portal marker */}
        <circle cx={200} cy={200} r={4} fill="none" stroke="#a855f7" strokeWidth={1.5} />
        <text x={206} y={196} fill="#71717a" fontSize={9}>
          0, 0 (±{bounds})
        </text>

        {/* Spawn markers on Overworld */}
        {dim === "overworld" &&
          agents.map(
            (a) =>
              a.spawn && (
                <circle
                  key={`spawn-${a.agent_id}`}
                  cx={toSvg(a.spawn.x)}
                  cy={toSvg(a.spawn.z)}
                  r={3}
                  fill="none"
                  stroke="#52525b"
                  strokeDasharray="2 2"
                />
              )
          )}

        {/* Agent markers */}
        {points.map(({ agent, color, pos }) => {
          const cx = toSvg(pos!.x);
          const cy = toSvg(pos!.z);
          const selected = agent.agent_id === selectedId;
          return (
            <g
              key={agent.agent_id}
              onClick={() => onSelect(agent.agent_id)}
              className="cursor-pointer"
            >
              {selected && (
                <circle cx={cx} cy={cy} r={11} fill="none" stroke="#ffffff" strokeWidth={1.5} />
              )}
              <circle
                cx={cx}
                cy={cy}
                r={6}
                fill={agent.dead ? "#ef4444" : color}
                opacity={agent.online ? 1 : 0.45}
                stroke="#09090b"
                strokeWidth={1.5}
              />
              <text
                x={cx + 9}
                y={cy + 3}
                fill="#e4e4e7"
                fontSize={10}
                fontWeight={selected ? 700 : 500}
              >
                {agent.name}
              </text>
            </g>
          );
        })}
      </svg>

      {points.length === 0 && (
        <p className="mt-2 text-center text-xs text-zinc-500">
          No agents currently tracked in {dim}.
        </p>
      )}
    </div>
  );
}