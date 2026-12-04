"use client";

import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { MatchConnectionInfo } from "@/lib/types";

export function ConnectionCard({
  matchId,
  token,
}: {
  matchId: string;
  token: string;
}) {
  const [info, setInfo] = useState<MatchConnectionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    fetch(`${API_URL}/v1/matches/${matchId}/connection`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
        return body as MatchConnectionInfo;
      })
      .then((data) => setInfo(data))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, [matchId, token]);

  if (loading) {
    return <p className="mt-3 text-xs text-zinc-500">Fetching connection details...</p>;
  }

  if (error) {
    return (
      <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-950/20 p-3 text-xs text-amber-300">
        {error}
      </div>
    );
  }

  if (!info) return null;

  const copySnippet = (agentId: string, cfg: MatchConnectionInfo["agents"][number]["mineflayer_config"]) => {
    const snippet = `const bot = mineflayer.createBot(${JSON.stringify(cfg, null, 2)});`;
    navigator.clipboard?.writeText(snippet);
    setCopiedId(agentId);
    setTimeout(() => setCopiedId(null), 1500);
  };

  return (
    <div className="mt-3 space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 rounded-full ${
              info.live ? "bg-emerald-400" : "bg-zinc-500"
            }`}
          />
          <span className="font-mono font-semibold text-zinc-200">
            {info.host}:{info.port}
          </span>
          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            MC {info.version}
          </span>
          <span className="text-[11px] text-zinc-400">
            {info.live ? "Server live" : "Awaiting launch"}
          </span>
        </div>
        <button
          onClick={load}
          className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800"
        >
          Refresh port
        </button>
      </div>

      {info.seed_hash && (
        <p className="font-mono text-[10px] text-zinc-500">
          Seed SHA-256: <span className="text-zinc-400">{info.seed_hash}</span>
        </p>
      )}

      <div className="space-y-2">
        {info.agents.map((a) => (
          <div
            key={a.agent_id}
            className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px]"
          >
            <div className="mb-1.5 flex items-center justify-between">
              <span className="font-semibold text-emerald-300">{a.mc_username}</span>
              <div className="flex items-center gap-2">
                {a.spawn_x !== null && a.spawn_z !== null && (
                  <span className="text-[10px] text-zinc-500">
                    spawn ({a.spawn_x}, {a.spawn_z})
                  </span>
                )}
                <button
                  onClick={() => copySnippet(a.agent_id, a.mineflayer_config)}
                  className="rounded bg-emerald-600/20 px-2 py-0.5 text-[10px] font-sans font-medium text-emerald-300 hover:bg-emerald-600/30"
                >
                  {copiedId === a.agent_id ? "Copied" : "Copy Mineflayer"}
                </button>
              </div>
            </div>
            <pre className="overflow-x-auto text-[10px] text-zinc-400">
              {JSON.stringify(a.mineflayer_config, null, 2)}
            </pre>
          </div>
        ))}
      </div>
    </div>
  );
}