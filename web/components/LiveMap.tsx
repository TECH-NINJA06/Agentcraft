"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LiveAgent, MapMeta } from "@/lib/types";
import { API_URL, normalizeDimension } from "@/lib/api";

const COLORS = [
  "#38bdf8", "#f472b6", "#4ade80", "#facc15",
  "#c084fc", "#fb923c", "#2dd4bf", "#f87171",
];

type Dim = "overworld" | "nether" | "end";
const DIM_KEY: Record<Dim, "overworld" | "nether" | "the_end"> = {
  overworld: "overworld",
  nether: "nether",
  end: "the_end",
};

const VIEW = 400; // the SVG is VIEW x VIEW units
const MIN_SPAN = 32; // blocks across the map, zoomed in all the way
const MAX_SPAN = 12000;
const GRID_STEPS = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096];

interface Camera {
  x: number; // world block at the centre of the map
  z: number;
  span: number; // blocks from edge to edge
}

function clampSpan(span: number) {
  return Math.min(MAX_SPAN, Math.max(MIN_SPAN, span));
}

export function LiveMap({
  matchId,
  agents,
  selectedId,
  onSelect,
}: {
  matchId?: string;
  agents: LiveAgent[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [dim, setDim] = useState<Dim>("overworld");
  const [meta, setMeta] = useState<MapMeta | null>(null);
  const [shown, setShown] = useState<{ url: string; dim: Dim } | null>(null);
  // The view the user panned or zoomed to; "key" ties it to the dimension it was made for.
  const [view, setView] = useState<(Camera & { key: string }) | null>(null);
  const [follow, setFollow] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState<{ x: number; z: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const drag = useRef<{ px: number; py: number; start: Camera; moved: boolean } | null>(null);

  // What the referee has drawn so far. While the seed is secret that is only the explored area.
  useEffect(() => {
    if (!matchId) return;
    let active = true;
    const load = () =>
      fetch(`${API_URL}/v1/matches/${matchId}/map/meta`)
        .then((r) => (r.ok ? r.json() : null))
        .then((m: MapMeta | null) => {
          if (active && m) setMeta(m);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [matchId]);

  const layer = meta?.dimensions?.[DIM_KEY[dim]] ?? null;
  const targetUrl =
    matchId && layer?.version
      ? `${API_URL}/v1/matches/${matchId}/map/${DIM_KEY[dim]}.png?v=${encodeURIComponent(layer.version)}`
      : null;

  // The next image is loaded before it replaces the current one, so the map does not flicker.
  useEffect(() => {
    if (!targetUrl) return;
    let active = true;
    const img = new Image();
    img.onload = () => {
      if (active) setShown({ url: targetUrl, dim });
    };
    img.src = targetUrl;
    return () => {
      active = false;
    };
  }, [targetUrl, dim]);
  const shownUrl = targetUrl && shown?.dim === dim ? shown.url : null;

  const points = useMemo(
    () =>
      agents
        .map((a, idx) => {
          const pos = a.pos
            ? { x: a.pos.x, z: a.pos.z, dim: normalizeDimension(a.pos.world ?? a.pos.dim) }
            : a.spawn
              ? { x: a.spawn.x, z: a.spawn.z, dim: "overworld" as Dim }
              : null;
          return { agent: a, color: COLORS[idx % COLORS.length], pos };
        })
        .filter((p) => p.pos && p.pos.dim === dim),
    [agents, dim]
  );

  const fit = useCallback((): Camera => {
    const xs = points.map((p) => p.pos!.x);
    const zs = points.map((p) => p.pos!.z);
    if (dim === "overworld") {
      for (const a of agents) {
        if (a.spawn) {
          xs.push(a.spawn.x);
          zs.push(a.spawn.z);
        }
      }
    }
    if (xs.length === 0) return { x: 0, z: 0, span: dim === "overworld" ? 1024 : 256 };
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minZ = Math.min(...zs), maxZ = Math.max(...zs);
    const span = clampSpan(Math.max(maxX - minX, maxZ - minZ) * 1.3 + 96);
    return { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2, span };
  }, [points, agents, dim]);

  // A fresh view (everyone in it) for each dimension, and once the first positions arrive.
  const viewKey = `${dim}:${points.length > 0}`;
  const selected = points.find((p) => p.agent.agent_id === selectedId) ?? null;
  const following = follow && selected !== null;
  const base: Camera = view && view.key === viewKey ? view : fit();
  const cam: Camera = following ? { ...base, x: selected.pos!.x, z: selected.pos!.z } : base;
  const moveTo = (next: Camera) => setView({ ...next, key: viewKey });
  const scale = VIEW / cam.span;
  const sx = (x: number) => VIEW / 2 + (x - cam.x) * scale;
  const sz = (z: number) => VIEW / 2 + (z - cam.z) * scale;

  const unitsPerPixel = () => {
    const rect = svgRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? VIEW / rect.width : 1;
  };
  const toWorld = (clientX: number, clientY: number) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    const u = ((clientX - rect.left) / rect.width) * VIEW;
    const v = ((clientY - rect.top) / rect.height) * VIEW;
    return { x: cam.x + (u - VIEW / 2) / scale, z: cam.z + (v - VIEW / 2) / scale, u, v };
  };

  const zoomAt = (factor: number, u = VIEW / 2, v = VIEW / 2) => {
    const span = clampSpan(cam.span * factor);
    const after = VIEW / span;
    // The block under the pointer stays where it is (the middle, when following an agent).
    const pu = following ? VIEW / 2 : u;
    const pv = following ? VIEW / 2 : v;
    const wx = cam.x + (pu - VIEW / 2) / scale;
    const wz = cam.z + (pv - VIEW / 2) / scale;
    moveTo({ span, x: wx - (pu - VIEW / 2) / after, z: wz - (pv - VIEW / 2) / after });
  };
  const zoomRef = useRef(zoomAt);
  useEffect(() => {
    zoomRef.current = zoomAt;
  });

  // React's wheel handler is passive and cannot stop the page from scrolling.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const u = ((e.clientX - rect.left) / rect.width) * VIEW;
      const v = ((e.clientY - rect.top) / rect.height) * VIEW;
      zoomRef.current(Math.pow(1.0015, e.deltaY), u, v);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    drag.current = { px: e.clientX, py: e.clientY, start: cam, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const w = toWorld(e.clientX, e.clientY);
    if (w) setHover({ x: Math.floor(w.x), z: Math.floor(w.z) });
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) {
      d.moved = true;
      setFollow(false);
      setDragging(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    const k = unitsPerPixel() / (VIEW / d.start.span);
    moveTo({ ...d.start, x: d.start.x - dx * k, z: d.start.z - dy * k });
  };
  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (drag.current?.moved && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    drag.current = null;
    setDragging(false);
  };

  // Grid lines every gridStep blocks, about six across.
  const gridStep = GRID_STEPS.find((s) => cam.span / s <= 7) ?? 4096;
  const lines: number[] = [];
  const firstLine = Math.ceil((cam.x - cam.span / 2) / gridStep) * gridStep;
  for (let g = firstLine; g <= cam.x + cam.span / 2; g += gridStep) lines.push(g);
  const zLines: number[] = [];
  const firstZ = Math.ceil((cam.z - cam.span / 2) / gridStep) * gridStep;
  for (let g = firstZ; g <= cam.z + cam.span / 2; g += gridStep) zLines.push(g);

  const imageBox = layer && shownUrl
    ? { x: sx(-layer.radius), y: sz(-layer.radius), size: layer.radius * 2 * scale }
    : null;
  const label = { paintOrder: "stroke" as const, stroke: "#09090b", strokeWidth: 3 };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">World Map</h2>
          {meta?.available && (
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                meta.mode === "full" ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"
              }`}
              title={
                meta.mode === "full"
                  ? "The whole biome map"
                  : "Only what agents have explored. The full map is shown when the tournament is over (it would give the seed away)."
              }
            >
              {meta.mode === "full" ? "BIOMES" : "EXPLORED ONLY"}
              {meta.delay_s ? ` · ${Math.round(meta.delay_s / 60)} MIN DELAY` : ""}
            </span>
          )}
        </div>
        <div className="flex gap-1 rounded-lg bg-zinc-900 p-1 text-xs">
          {(["overworld", "nether", "end"] as Dim[]).map((d) => (
            <button
              key={d}
              onClick={() => setDim(d)}
              className={`rounded-md px-2.5 py-1 capitalize transition ${
                dim === d ? "bg-emerald-600 font-medium text-white" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {d}
            </button>
          ))}
        </div>
      </div>

      <div className="relative">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEW} ${VIEW}`}
          className={`aspect-square w-full touch-none select-none rounded-lg bg-[#0b0e14] ${
            dragging ? "cursor-grabbing" : "cursor-grab"
          }`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => setHover(null)}
          onDoubleClick={(e) => {
            const w = toWorld(e.clientX, e.clientY);
            if (w) zoomAt(0.5, w.u, w.v);
          }}
        >
          <defs>
            <pattern id="fog" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="8" stroke="#151a23" strokeWidth="3" />
            </pattern>
          </defs>
          <rect x={0} y={0} width={VIEW} height={VIEW} fill="url(#fog)" />

          {imageBox && (
            <image
              href={shownUrl!}
              x={imageBox.x}
              y={imageBox.y}
              width={imageBox.size}
              height={imageBox.size}
              preserveAspectRatio="none"
              opacity={0.9}
              style={{ imageRendering: "pixelated" }}
            />
          )}

          {lines.map((g) => (
            <g key={`x${g}`}>
              <line x1={sx(g)} y1={0} x2={sx(g)} y2={VIEW} stroke={g === 0 ? "rgba(244,244,245,0.35)" : "rgba(244,244,245,0.12)"} />
              <text x={sx(g) + 2} y={VIEW - 4} fill="#a1a1aa" fontSize={8} style={label}>{g}</text>
            </g>
          ))}
          {zLines.map((g) => (
            <g key={`z${g}`}>
              <line x1={0} y1={sz(g)} x2={VIEW} y2={sz(g)} stroke={g === 0 ? "rgba(244,244,245,0.35)" : "rgba(244,244,245,0.12)"} />
              <text x={3} y={sz(g) - 2} fill="#a1a1aa" fontSize={8} style={label}>{g}</text>
            </g>
          ))}

          <circle cx={sx(0)} cy={sz(0)} r={4} fill="none" stroke="#a855f7" strokeWidth={1.5} />

          {dim === "overworld" &&
            agents.map(
              (a) =>
                a.spawn && (
                  <circle
                    key={`spawn-${a.agent_id}`}
                    cx={sx(a.spawn.x)}
                    cy={sz(a.spawn.z)}
                    r={3}
                    fill="none"
                    stroke="#e4e4e7"
                    strokeDasharray="2 2"
                  />
                )
            )}

          {points.map(({ agent, color, pos }) => {
            const cx = sx(pos!.x);
            const cy = sz(pos!.z);
            const isSelected = agent.agent_id === selectedId;
            return (
              <g
                key={agent.agent_id}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onSelect(agent.agent_id)}
                className="cursor-pointer"
              >
                {isSelected && <circle cx={cx} cy={cy} r={11} fill="none" stroke="#ffffff" strokeWidth={1.5} />}
                <circle
                  cx={cx}
                  cy={cy}
                  r={6}
                  fill={agent.dead ? "#ef4444" : color}
                  opacity={agent.online ? 1 : 0.45}
                  stroke="#09090b"
                  strokeWidth={1.5}
                />
                <text x={cx + 9} y={cy + 3} fill="#f4f4f5" fontSize={10} fontWeight={isSelected ? 700 : 600} style={label}>
                  {agent.name}
                </text>
              </g>
            );
          })}
        </svg>

        <div className="absolute right-2 top-2 flex flex-col gap-1">
          <button
            onClick={() => zoomAt(1 / 1.6)}
            className="h-7 w-7 rounded-md bg-zinc-900/90 text-sm text-zinc-200 hover:bg-zinc-800"
            title="Zoom in"
          >
            +
          </button>
          <button
            onClick={() => zoomAt(1.6)}
            className="h-7 w-7 rounded-md bg-zinc-900/90 text-sm text-zinc-200 hover:bg-zinc-800"
            title="Zoom out"
          >
            −
          </button>
        </div>
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400">
        <div className="flex gap-1">
          <button
            onClick={() => {
              setFollow(false);
              moveTo(fit());
            }}
            className="rounded-md bg-zinc-900 px-2 py-1 hover:text-zinc-100"
          >
            Fit all
          </button>
          <button
            disabled={!selected}
            onClick={() => setFollow((f) => !f)}
            className={`rounded-md px-2 py-1 ${
              following ? "bg-emerald-600 text-white" : "bg-zinc-900 hover:text-zinc-100"
            } disabled:opacity-40`}
            title={selected ? "Keep the selected agent in the middle" : "Select an agent to follow it"}
          >
            {following ? `Following ${selected.agent.name}` : "Follow selected"}
          </button>
        </div>
        <span className="font-mono">
          {hover ? `x ${hover.x}, z ${hover.z}` : `${Math.round(cam.span)} blocks across`}
        </span>
      </div>

      {points.length === 0 && (
        <p className="mt-2 text-center text-xs text-zinc-500">No agents in the {dim} right now.</p>
      )}
      {meta && !meta.available && (
        <p className="mt-1 text-center text-[11px] text-zinc-500">No biome map for this match yet.</p>
      )}
    </div>
  );
}
