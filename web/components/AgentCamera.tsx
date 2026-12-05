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
    <section className="mc-panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b-4 border-black bg-[#1d1d22] px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="mc-live-dot inline-block" />
          <span className="font-pixel text-[10px] text-[var(--color-redstone)]">REC</span>
          <h2 className="!text-[12px] !text-white">Watching {agentName}</h2>
        </div>
        <div className="flex items-center gap-2">
          {(["third", "first"] as CameraMode[]).map((m) => (
            <button
              key={m}
              onClick={() => onMode(m)}
              className={`px-4 py-2 text-sm ${mode === m ? "mc-btn-grass" : "text-zinc-200"}`}
            >
              {m === "first" ? "Their eyes" : "Behind them"}
            </button>
          ))}
          <button onClick={onClose} className="px-3 py-2 text-sm text-zinc-200" title="Stop watching">
            ✕
          </button>
        </div>
      </div>
      <iframe
        key={src}
        src={src}
        title={`${agentName} camera`}
        className="block aspect-video max-h-[72vh] w-full bg-black"
        allow="fullscreen"
      />
    </section>
  );
}
