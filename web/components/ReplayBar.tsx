"use client";

import { KeyMoment } from "@/lib/replay";

const SPEEDS = [1, 5, 20, 50] as const;

export function ReplayBar({
  total,
  cursor,
  playing,
  speed,
  moments,
  onCursorChange,
  onTogglePlay,
  onSpeedChange,
}: {
  total: number;
  cursor: number;
  playing: boolean;
  speed: number;
  moments: KeyMoment[];
  onCursorChange: (idx: number) => void;
  onTogglePlay: () => void;
  onSpeedChange: (speed: number) => void;
}) {
  const maxIdx = Math.max(0, total - 1);
  const nextMoment = moments.find((m) => m.index > cursor);

  return (
    <section className="rounded-xl border border-indigo-500/30 bg-zinc-950 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button
            onClick={onTogglePlay}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
          >
            {playing ? "Pause" : cursor >= maxIdx ? "Replay" : "Play"}
          </button>
          <button
            onClick={() => onCursorChange(Math.max(0, cursor - 1))}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300 hover:bg-zinc-800"
          >
            -1
          </button>
          <button
            onClick={() => onCursorChange(Math.min(maxIdx, cursor + 1))}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300 hover:bg-zinc-800"
          >
            +1
          </button>
          <div className="ml-2 flex rounded-lg bg-zinc-900 p-0.5 text-xs">
            {SPEEDS.map((s) => (
              <button
                key={s}
                onClick={() => onSpeedChange(s)}
                className={`rounded-md px-2 py-1 font-mono transition ${
                  speed === s ? "bg-indigo-600 text-white" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {s}x
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs">
          {nextMoment && (
            <button
              onClick={() => onCursorChange(nextMoment.index)}
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-zinc-300 hover:border-indigo-500/50"
            >
              Next key event: <span className="text-indigo-300">{nextMoment.label}</span> →
            </button>
          )}
          <span className="font-mono text-zinc-400">
            Event {Math.min(cursor + 1, total)} / {total}
          </span>
        </div>
      </div>

      {/* Scrubber slider + key moment markers */}
      <div className="relative pt-2">
        <input
          type="range"
          min={0}
          max={maxIdx}
          value={Math.min(cursor, maxIdx)}
          onChange={(e) => onCursorChange(Number(e.target.value))}
          className="w-full cursor-pointer accent-indigo-500"
        />
        <div className="relative mt-1 h-2.5 w-full">
          {maxIdx > 0 &&
            moments.map((m) => (
              <button
                key={m.seq}
                title={`t:${m.tick} — ${m.label}`}
                onClick={() => onCursorChange(m.index)}
                style={{ left: `${(m.index / maxIdx) * 100}%` }}
                className={`absolute top-0 h-2.5 w-1.5 -translate-x-1/2 rounded-full opacity-80 hover:scale-125 hover:opacity-100 ${m.color}`}
              />
            ))}
        </div>
      </div>
    </section>
  );
}