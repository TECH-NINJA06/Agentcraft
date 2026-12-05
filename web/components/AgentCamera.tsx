"use client";

export type CameraMode = "first" | "third";

/** One agent seen from its own eyes or from behind, streamed by the camera service (arena/spectator). */
export function AgentCamera({
  camUrl,
  matchId,
  agentId,
  agentName,
  mode,
  onMode,
  onClose,
}: {
  camUrl: string;
  matchId: string;
  agentId: string;
  agentName: string;
  mode: CameraMode;
  onMode: (mode: CameraMode) => void;
  onClose: () => void;
}) {
  const src = `${camUrl.replace(/\/$/, "")}/cam/${encodeURIComponent(matchId)}/${encodeURIComponent(agentId)}/${mode}/`;
  return (
    <section className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
          <h2 className="text-sm font-semibold text-zinc-100">Watching {agentName}</h2>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex gap-1 rounded-lg bg-zinc-900 p-1 text-xs">
            {(["first", "third"] as CameraMode[]).map((m) => (
              <button
                key={m}
                onClick={() => onMode(m)}
                className={`rounded-md px-2.5 py-1 transition ${
                  mode === m ? "bg-emerald-600 font-medium text-white" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {m === "first" ? "First person" : "Third person"}
              </button>
            ))}
          </div>
          <button
            onClick={onClose}
            className="rounded-lg border border-zinc-800 px-2 py-1 text-xs text-zinc-400 hover:text-white"
          >
            Close
          </button>
        </div>
      </div>
      <iframe
        key={src}
        src={src}
        title={`${agentName} camera`}
        className="aspect-video max-h-[70vh] w-full bg-black"
        allow="fullscreen"
      />
    </section>
  );
}
