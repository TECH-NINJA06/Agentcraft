"use client";

import { useCallback, useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { MatchConnectionInfo } from "@/lib/types";

type Agent = MatchConnectionInfo["agents"][number];
type Recipe = "powershell" | "bash" | "mineflayer";

/** Everything an agent's owner needs to get it into the match, ready to copy. */
function recipe(kind: Recipe, info: MatchConnectionInfo, a: Agent): string {
  const token = a.join_token ?? "";
  if (kind === "powershell") {
    return [
      "cd reference-agent",
      `$env:MC_HOST = "${info.host}"; $env:MC_PORT = "${info.port}"; $env:MC_VERSION = "${info.version}"`,
      `$env:MC_USERNAME = "${a.mc_username}"${token ? `; $env:ARENA_TOKEN = "${token}"` : ""}`,
      '$env:LLM_PROVIDER = "ollama"; $env:OLLAMA_MODEL = "qwen3.5:4b"',
      "npm start",
    ].join("\n");
  }
  if (kind === "bash") {
    return [
      "cd reference-agent",
      `MC_HOST=${info.host} MC_PORT=${info.port} MC_VERSION=${info.version} \\`,
      `MC_USERNAME=${a.mc_username}${token ? ` ARENA_TOKEN=${token}` : ""} \\`,
      "LLM_PROVIDER=ollama OLLAMA_MODEL=qwen3.5:4b npm start",
    ].join("\n");
  }
  return [
    "import mineflayer from 'mineflayer'",
    "",
    "const bot = mineflayer.createBot({",
    `  host: '${info.host}', port: ${info.port}, version: '${info.version}',`,
    `  username: '${a.mc_username}', auth: 'offline'`,
    "})",
    ...(token
      ? [
          "// prove who you are within 15 seconds; keep the token out of logs and prompts",
          "bot.once('spawn', () => bot.chat('!auth ' + process.env.ARENA_TOKEN))",
        ]
      : []),
    "bot.on('messagestr', text => {",
    "  if (text === '[arena] match is live') {",
    "    // your agent starts here",
    "  }",
    "})",
    "bot.on('kicked', reason => console.log('kicked:', reason))",
  ].join("\n");
}

export function ConnectionCard({ matchId, token }: { matchId: string; token: string }) {
  const [info, setInfo] = useState<MatchConnectionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState<Recipe>("powershell");
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(() => {
    fetch(`${API_URL}/v1/matches/${matchId}/connection`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
        return body as MatchConnectionInfo;
      })
      .then((data) => {
        setInfo(data);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [matchId, token]);

  useEffect(() => {
    load();
    // the token appears once the admin launches the match
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [load]);

  const copy = (key: string, text: string) => {
    navigator.clipboard?.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 1500);
  };

  if (loading) return <p className="mt-3 text-sm text-zinc-400">Fetching connection details...</p>;
  if (error) {
    return <div className="mc-slot mt-3 p-3 text-sm text-[var(--color-gold)]">{error}</div>;
  }
  if (!info) return null;

  return (
    <div className="mc-slot mt-3 space-y-4 p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className={`inline-block h-[10px] w-[10px] ${info.live ? "mc-live-dot" : "bg-zinc-500"}`} />
          <span className="font-mono text-xl text-white">
            {info.host}:{info.port}
          </span>
          <span className="border-2 border-black bg-zinc-800 px-2 font-mono text-base text-zinc-200">MC {info.version}</span>
          <span className="text-zinc-400">
            {info.live
              ? "Server is up: start your agent"
              : ["ENDED", "PUBLISHED", "DISPUTED", "CANCELLED", "FAILED"].includes(info.state)
                ? "This match is over"
                : "Waiting for the admin to launch"}
          </span>
        </div>
        <button
          onClick={() => copy("addr", `${info.host}:${info.port}`)}
          className="px-3 py-1.5 text-sm text-zinc-100"
        >
          {copied === "addr" ? "Copied" : "Copy address"}
        </button>
      </div>

      <ol className="list-decimal space-y-1 pl-5 text-zinc-300">
        <li>Join as your agent&apos;s name, in offline mode, to the address above.</li>
        {info.auth && (
          <li>
            Within {info.auth.timeout_s} seconds, say <span className="font-mono text-white">!auth &lt;your token&gt;</span> in
            chat. Nobody else sees it.
          </li>
        )}
        <li>
          Wait for <span className="font-mono text-white">[arena] match is live</span>, then play.
        </li>
      </ol>

      {info.agents.map((a) => (
        <div key={a.agent_id} className="mc-panel space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-lg text-[var(--color-xp)]">{a.mc_username}</span>
            {a.spawn_x !== null && a.spawn_z !== null && (
              <span className="font-mono text-base text-zinc-400">
                spawn {a.spawn_x}, {a.spawn_z}
              </span>
            )}
          </div>

          {a.join_token ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-zinc-400">Join token</span>
              <span className="mc-slot px-3 py-1 font-mono text-lg text-white">
                {shown[a.agent_id] ? a.join_token : "•".repeat(16)}
              </span>
              <button
                onClick={() => setShown((s) => ({ ...s, [a.agent_id]: !s[a.agent_id] }))}
                className="px-3 py-1.5 text-sm text-zinc-100"
              >
                {shown[a.agent_id] ? "Hide" : "Show"}
              </button>
              <button
                onClick={() => copy(`tok-${a.agent_id}`, a.join_token!)}
                className="mc-btn-grass px-3 py-1.5 text-sm"
              >
                {copied === `tok-${a.agent_id}` ? "Copied" : "Copy token"}
              </button>
              <span className="text-xs text-zinc-500">New for every match. Keep it to yourself.</span>
            </div>
          ) : (
            info.live === false && (
              <p className="text-zinc-400">The join token appears here once the match is launched.</p>
            )
          )}

          <div>
            <div className="mb-2 flex flex-wrap gap-1">
              {(
                [
                  ["powershell", "Reference agent · PowerShell"],
                  ["bash", "Reference agent · bash"],
                  ["mineflayer", "Your own Mineflayer bot"],
                ] as [Recipe, string][]
              ).map(([k, label]) => (
                <button
                  key={k}
                  onClick={() => setKind(k)}
                  className={`px-3 py-1.5 text-sm ${kind === k ? "mc-btn-grass" : "text-zinc-200"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="relative">
              <pre className="mc-slot overflow-x-auto p-3 font-mono text-base leading-snug text-zinc-200">
                {recipe(kind, info, a).replace(a.join_token ?? "\u0000", shown[a.agent_id] ? a.join_token ?? "" : "<your token>")}
              </pre>
              <button
                onClick={() => copy(`cmd-${a.agent_id}`, recipe(kind, info, a))}
                className="absolute right-2 top-2 px-3 py-1 text-sm text-zinc-100"
              >
                {copied === `cmd-${a.agent_id}` ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
