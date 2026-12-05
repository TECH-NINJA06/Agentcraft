"use client";

import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { API_URL } from "@/lib/api";
import {
  AdminAuditEntry,
  AdminDispute,
  AdminJob,
  AdminLogsResponse,
  AdminRosterResponse,
  MatchSummary,
  TournamentSummary,
} from "@/lib/types";

type Tab = "matches" | "tournaments" | "disputes" | "audit";

const TOKEN_OVERRIDE_KEY = "arena_admin_token_override";

export function AdminConsole() {
  const [tab, setTab] = useState<Tab>("matches");
  const [tokenOverride, setTokenOverride] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [unauthorized, setUnauthorized] = useState(false);

  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [roster, setRoster] = useState<AdminRosterResponse>({
    teams: [],
    agents: [],
  });
  const [jobs, setJobs] = useState<AdminJob[]>([]);
  const [disputes, setDisputes] = useState<AdminDispute[]>([]);
  const [audit, setAudit] = useState<AdminAuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);

  // Create tournament form
  const [tourName, setTourName] = useState("");
  const [tourVersion, setTourVersion] = useState("1.21.11");
  const [tourSeed, setTourSeed] = useState("");
  const [tourHours, setTourHours] = useState(6);
  const [tourSeason, setTourSeason] = useState("");

  // Schedule match form
  const [matchTourId, setMatchTourId] = useState("");
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);

  // Launch parameters
  const [countdownSec, setCountdownSec] = useState(10);
  const [waitAgentsSec, setWaitAgentsSec] = useState(45);
  const [difficulty, setDifficulty] = useState("hard");
  const [onlineMode, setOnlineMode] = useState(false);

  // Log viewer
  const [logMatchId, setLogMatchId] = useState<string | null>(null);
  const [logs, setLogs] = useState<AdminLogsResponse | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logAgentId, setLogAgentId] = useState<string>("");

  // Dispute rulings by ID
  const [rulings, setRulings] = useState<Record<number, string>>({});

  const flash = (kind: "ok" | "err", text: string) => setBanner({ kind, text });

  const adminFetch = useCallback(
    async (path: string, init?: RequestInit, explicitToken?: string) => {
      const headers = new Headers(init?.headers);
      const tok = explicitToken ?? tokenOverride;
      if (tok) headers.set("X-Admin-Token", tok);
      if (init?.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      const res = await fetch(`/api/admin/${path}`, { ...init, headers });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) {
        setUnauthorized(true);
        throw new Error(data.detail || "Unauthorized admin token");
      }
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}`);
      }
      setUnauthorized(false);
      return data;
    },
    [tokenOverride],
  );

  const loadAll = useCallback(
    async (explicitToken?: string) => {
      setLoading(true);
      try {
        const [
          tourRes,
          matchRes,
          rosterData,
          jobsData,
          disputesData,
          auditData,
        ] = await Promise.all([
          fetch(`${API_URL}/v1/tournaments`).then((r) =>
            r.ok ? r.json() : { tournaments: [] },
          ),
          fetch(`${API_URL}/v1/matches?limit=50`).then((r) =>
            r.ok ? r.json() : { matches: [] },
          ),
          adminFetch("roster", undefined, explicitToken),
          adminFetch("jobs", undefined, explicitToken),
          adminFetch("disputes", undefined, explicitToken),
          adminFetch("audit?limit=50", undefined, explicitToken),
        ]);

        const tList: TournamentSummary[] = tourRes.tournaments ?? [];
        setTournaments(tList);
        if (tList.length > 0) {
          setMatchTourId((prev) => prev || tList[0].id);
        }
        setMatches(matchRes.matches ?? []);
        setRoster(rosterData as AdminRosterResponse);
        setJobs((jobsData.jobs ?? []) as AdminJob[]);
        setDisputes((disputesData.disputes ?? []) as AdminDispute[]);
        setAudit((auditData.entries ?? []) as AdminAuditEntry[]);
      } catch (err) {
        if (!unauthorized) {
          flash("err", err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoading(false);
      }
    },
    [adminFetch, unauthorized],
  );

  useEffect(() => {
    const saved = sessionStorage.getItem(TOKEN_OVERRIDE_KEY) ?? "";
    if (saved) setTokenOverride(saved);
    loadAll(saved);
  }, []);

  const jobByMatch = useMemo(() => {
    const map = new Map<string, AdminJob>();
    for (const j of jobs) map.set(j.match_id, j);
    return map;
  }, [jobs]);

  const activeJobsCount = useMemo(
    () =>
      jobs.filter(
        (j) =>
          !j.done && ["starting", "running", "stopping"].includes(j.status),
      ).length,
    [jobs],
  );

  const openDisputesCount = useMemo(
    () => disputes.filter((d) => d.status.toLowerCase() === "open").length,
    [disputes],
  );

  const loadLogs = useCallback(
    async (matchId: string, agentId: string = "") => {
      setLogMatchId(matchId);
      setLogAgentId(agentId);
      setLogsLoading(true);
      try {
        const path = agentId
          ? `matches/${matchId}/agents/${agentId}/logs?lines=100`
          : `matches/${matchId}/logs?lines=100`;
        const data: AdminLogsResponse = await adminFetch(path);
        setLogs(data);
      } catch (err) {
        flash("err", err instanceof Error ? err.message : String(err));
      } finally {
        setLogsLoading(false);
      }
    },
    [adminFetch],
  );

  useEffect(() => {
    if (activeJobsCount === 0 && !logMatchId) return;
    const id = setInterval(() => {
      adminFetch("jobs")
        .then((d) => setJobs((d.jobs ?? []) as AdminJob[]))
        .catch(() => {});
      if (logMatchId) {
        const path = logAgentId
          ? `matches/${logMatchId}/agents/${logAgentId}/logs?lines=100`
          : `matches/${logMatchId}/logs?lines=100`;
        adminFetch(path)
          .then((d) => setLogs(d as AdminLogsResponse))
          .catch(() => {});
      }
    }, 4000);
    return () => clearInterval(id);
  }, [activeJobsCount, logMatchId, logAgentId, adminFetch]);

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    const cleaned = tokenInput.trim();
    if (!cleaned) return;
    sessionStorage.setItem(TOKEN_OVERRIDE_KEY, cleaned);
    setTokenOverride(cleaned);
    setBanner(null);
    await loadAll(cleaned);
  };

  const handleCreateTournament = async (e: FormEvent) => {
    e.preventDefault();
    if (!tourName.trim() || !tourSeed.trim()) return;
    try {
      const data = await adminFetch("tournaments", {
        method: "POST",
        body: JSON.stringify({
          name: tourName.trim(),
          version: tourVersion.trim() || "1.21.11",
          seed: tourSeed.trim(),
          max_duration_hours: tourHours,
          season: tourSeason.trim() || null,
          rules_json: {},
        }),
      });
      setTourName("");
      setTourSeed("");
      setMatchTourId(data.id);
      flash(
        "ok",
        `Created tournament ${data.id} (seed hash ${String(data.seed_hash).slice(0, 12)}…).`,
      );
      await loadAll();
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const toggleAgent = (id: string) => {
    setSelectedAgents((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleCreateMatch = async (e: FormEvent) => {
    e.preventDefault();
    if (!matchTourId || selectedAgents.length === 0) return;
    try {
      const data = await adminFetch("matches", {
        method: "POST",
        body: JSON.stringify({
          tournament_id: matchTourId,
          agent_ids: selectedAgents,
        }),
      });
      setSelectedAgents([]);
      flash(
        "ok",
        `Scheduled match ${data.match_id} with ${selectedAgents.length} agents.`,
      );
      await loadAll();
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchMatch = async (matchId: string) => {
    try {
      const data = await adminFetch(`matches/${matchId}/launch`, {
        method: "POST",
        body: JSON.stringify({
          countdown_seconds: countdownSec,
          wait_for_agents_s: waitAgentsSec,
          online_mode: onlineMode,
          difficulty,
        }),
      });
      flash("ok", `Launched ${matchId} on MC port ${data.job.mc_port}.`);
      await loadAll();
      await loadLogs(matchId);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopMatch = async (matchId: string) => {
    try {
      const data = await adminFetch(`matches/${matchId}/stop`, {
        method: "POST",
        body: JSON.stringify({ reason: "admin_console_stop" }),
      });
      flash("ok", `Stop signal sent to ${matchId} (${data.method}).`);
      await loadAll();
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePublishMatch = async (matchId: string) => {
    try {
      await adminFetch(`matches/${matchId}/publish`, { method: "POST" });
      flash("ok", `Published ${matchId} to the public season leaderboard.`);
      await loadAll();
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleResolveDispute = async (
    disputeId: number,
    status: "resolved" | "dismissed",
  ) => {
    const resolution =
      (rulings[disputeId] ?? "").trim() || `${status} by admin`;
    try {
      const data = await adminFetch(`disputes/${disputeId}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          status,
          resolution,
          recalculate_scores: true,
        }),
      });
      flash(
        "ok",
        `Dispute #${disputeId} marked ${status} (remaining open on ${data.match_id}: ${data.remaining_open_disputes}).`,
      );
      await loadAll();
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  if (unauthorized) {
    return (
      <main className="mx-auto max-w-md space-y-6 p-6 text-zinc-100">
        <header>
          <Link href="/" className="text-xs text-zinc-400 hover:text-zinc-200">
            ← Arena Overview
          </Link>
          <h1 className="mt-2 text-2xl font-bold tracking-tight">
            Admin Ops Console
          </h1>
          <p className="mt-1 text-sm text-zinc-400">
            Enter the server&apos;s{" "}
            <code className="text-zinc-300">ARENA_ADMIN_TOKEN</code>. It stays in
            this browser and is sent with each admin request.
          </p>
        </header>

        <form
          onSubmit={handleUnlock}
          className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-950 p-5"
        >
          <div>
            <label className="mb-1 block text-xs text-zinc-400">
              Admin Token
            </label>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="dev-admin-secret-change-me"
              required
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-sm text-zinc-100 outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="submit"
            className="w-full rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500"
          >
            Unlock Console
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-7xl space-y-6 p-6 text-zinc-100">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
        <div>
          <div className="flex items-center gap-3 text-xs text-zinc-400">
            <Link href="/" className="hover:text-zinc-200">
              ← Arena Overview
            </Link>
            <span>·</span>
            <Link href="/portal" className="hover:text-zinc-200">
              Team Portal
            </Link>
          </div>
          <div className="mt-1 flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight">
              Admin Ops Console
            </h1>
            {activeJobsCount > 0 && (
              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 font-mono text-xs text-emerald-300">
                {activeJobsCount} live runner{activeJobsCount > 1 ? "s" : ""}
              </span>
            )}
          </div>
        </div>

        <button
          onClick={() => loadAll()}
          disabled={loading}
          className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
        >
          {loading ? "Refreshing..." : "Refresh All"}
        </button>
      </header>

      {banner && (
        <div
          className={`flex items-center justify-between rounded-lg border p-3 text-xs ${
            banner.kind === "ok"
              ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-300"
              : "border-red-500/40 bg-red-950/30 text-red-300"
          }`}
        >
          <span>{banner.text}</span>
          <button
            onClick={() => setBanner(null)}
            className="ml-4 opacity-70 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-zinc-800 pb-3 text-xs font-medium">
        {(
          [
            { id: "matches", label: `Matches & Runner (${matches.length})` },
            { id: "tournaments", label: `Tournaments (${tournaments.length})` },
            { id: "disputes", label: `Disputes (${openDisputesCount} open)` },
            { id: "audit", label: `Audit Log (${audit.length})` },
          ] as Array<{ id: Tab; label: string }>
        ).map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-lg px-3 py-1.5 transition ${
              tab === t.id
                ? "bg-emerald-600 text-white"
                : "border border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* TAB 1: MATCHES & RUNNER */}
      {tab === "matches" && (
        <div className="space-y-6">
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Schedule new match */}
            <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-5">
              <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
                Schedule Match
              </h2>
              <form onSubmit={handleCreateMatch} className="space-y-3 text-xs">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    Tournament
                  </label>
                  <select
                    value={matchTourId}
                    onChange={(e) => setMatchTourId(e.target.value)}
                    required
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100"
                  >
                    <option value="" disabled>
                      Select tournament...
                    </option>
                    {tournaments.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.version})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                    <span>Roster ({selectedAgents.length} selected)</span>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedAgents(
                          selectedAgents.length === roster.agents.length
                            ? []
                            : roster.agents.map((a) => a.id),
                        )
                      }
                      className="text-emerald-400 hover:underline"
                    >
                      {selectedAgents.length === roster.agents.length
                        ? "Clear"
                        : "Select all"}
                    </button>
                  </div>
                  <div className="max-h-52 space-y-1 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/50 p-2">
                    {roster.agents.map((a) => {
                      const checked = selectedAgents.includes(a.id);
                      return (
                        <label
                          key={a.id}
                          className={`flex cursor-pointer items-center justify-between rounded px-2 py-1.5 transition ${
                            checked
                              ? "bg-emerald-600/20 text-emerald-200"
                              : "hover:bg-zinc-900"
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleAgent(a.id)}
                              className="accent-emerald-500"
                            />
                            <span className="font-medium">{a.name}</span>
                            <span className="text-[10px] text-zinc-500">
                              {a.team_name}
                            </span>
                          </div>
                          <span className="font-mono text-[10px] uppercase text-zinc-400">
                            {a.division}
                          </span>
                        </label>
                      );
                    })}
                    {roster.agents.length === 0 && (
                      <p className="py-2 text-center text-zinc-500">
                        Register agents in /portal first.
                      </p>
                    )}
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={!matchTourId || selectedAgents.length === 0}
                  className="w-full rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                >
                  Create Match ({selectedAgents.length} agents)
                </button>
              </form>
            </section>

            {/* Default Launch Settings */}
            <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-7">
              <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
                Paper Launcher Settings
              </h2>
              <div className="grid gap-3 text-xs sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    Countdown (seconds)
                  </label>
                  <input
                    type="number"
                    min={3}
                    max={300}
                    value={countdownSec}
                    onChange={(e) => setCountdownSec(Number(e.target.value))}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    Wait for Agents (seconds)
                  </label>
                  <input
                    type="number"
                    min={5}
                    max={600}
                    value={waitAgentsSec}
                    onChange={(e) => setWaitAgentsSec(Number(e.target.value))}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    Difficulty
                  </label>
                  <select
                    value={difficulty}
                    onChange={(e) => setDifficulty(e.target.value)}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100"
                  >
                    <option value="easy">easy</option>
                    <option value="normal">normal</option>
                    <option value="hard">hard</option>
                  </select>
                </div>
                <div className="flex items-end pb-2">
                  <label className="flex cursor-pointer items-center gap-2 text-zinc-300">
                    <input
                      type="checkbox"
                      checked={onlineMode}
                      onChange={(e) => setOnlineMode(e.target.checked)}
                      className="accent-emerald-500"
                    />
                    <span>
                      Mojang online-mode=true (requires real accounts)
                    </span>
                  </label>
                </div>
              </div>
              <p className="mt-3 text-[11px] text-zinc-500">
                Ports are auto-allocated starting at{" "}
                <code className="text-zinc-300">25600</code> and published to
                Redis so competitors see live credentials in{" "}
                <code className="text-zinc-300">/portal</code>.
              </p>
            </section>
          </div>

          {/* Match operations table */}
          <section className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
              Match Operations
            </h2>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-zinc-800 text-zinc-400">
                <tr>
                  <th className="py-2 pr-3">Match</th>
                  <th className="py-2 pr-3">Tournament</th>
                  <th className="py-2 pr-3">State</th>
                  <th className="py-2 pr-3">Runner Job</th>
                  <th className="py-2 pr-3 text-right">Agents</th>
                  <th className="py-2 text-right">Controls</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-900">
                {matches.map((m) => {
                  const job = jobByMatch.get(m.id);
                  const isRunning = Boolean(
                    job &&
                    !job.done &&
                    ["starting", "running", "stopping"].includes(job.status),
                  );
                  const canLaunch =
                    !isRunning && ["REGISTERED", "VERIFIED"].includes(m.state);
                  const canPublish = m.state === "ENDED";

                  return (
                    <tr key={m.id}>
                      <td className="py-2.5 pr-3 font-mono font-semibold">
                        <Link
                          href={`/matches/${m.id}`}
                          className="text-zinc-100 hover:text-emerald-400"
                        >
                          {m.id}
                        </Link>
                      </td>
                      <td className="py-2.5 pr-3 text-zinc-400">
                        {m.tournament_name ?? "Standalone"}
                      </td>
                      <td className="py-2.5 pr-3">
                        <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                          {m.state}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 font-mono text-[11px]">
                        {job ? (
                          <span
                            className={
                              isRunning ? "text-emerald-300" : "text-zinc-400"
                            }
                          >
                            {job.status} :{job.mc_port}
                            {job.error ? ` (${job.error.slice(0, 40)})` : ""}
                          </span>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-right font-mono text-zinc-300">
                        {m.agent_count}
                      </td>
                      <td className="py-2.5 text-right">
                        <div className="flex justify-end gap-1.5">
                          {canLaunch && (
                            <button
                              onClick={() => handleLaunchMatch(m.id)}
                              className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                            >
                              Launch
                            </button>
                          )}
                          {isRunning && (
                            <button
                              onClick={() => handleStopMatch(m.id)}
                              className="rounded bg-red-600/80 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-500"
                            >
                              Stop
                            </button>
                          )}
                          {canPublish && (
                            <button
                              onClick={() => handlePublishMatch(m.id)}
                              className="rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500"
                            >
                              Publish
                            </button>
                          )}
                          <button
                            onClick={() => loadLogs(m.id)}
                            className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800"
                          >
                            Logs
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {matches.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-4 text-center text-zinc-500">
                      No matches scheduled yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>

          {/* Paper server.log tail viewer */}
          {logMatchId && (
            <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-mono text-xs font-semibold text-zinc-300">
                  {logAgentId ? `agents/${logAgentId}.log` : "server.log"} —{" "}
                  {logMatchId}
                </h3>
                <div className="flex items-center gap-2 text-xs">
                  <select
                    value={logAgentId}
                    onChange={(e) => loadLogs(logMatchId, e.target.value)}
                    className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200"
                  >
                    <option value="">server.log (Paper)</option>
                    {roster.agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        agent: {a.name} ({a.id})
                      </option>
                    ))}
                  </select>
                  <button
                    onClick={() => loadLogs(logMatchId, logAgentId)}
                    className="rounded border border-zinc-700 px-2 py-0.5 text-zinc-300 hover:bg-zinc-800"
                  >
                    {logsLoading ? "Loading..." : "Refresh tail"}
                  </button>
                  <button
                    onClick={() => {
                      setLogMatchId(null);
                      setLogAgentId("");
                      setLogs(null);
                    }}
                    className="text-zinc-500 hover:text-zinc-200"
                  >
                    Close
                  </button>
                </div>
              </div>
              <pre className="max-h-72 overflow-auto rounded-lg bg-black p-3 font-mono text-[11px] leading-relaxed text-zinc-300">
                {logs?.exists
                  ? logs.lines.join("\n") || "(log file empty)"
                  : "No log file on disk for this selection yet."}
              </pre>
            </section>
          )}
        </div>
      )}

      {/* TAB 2: TOURNAMENTS */}
      {tab === "tournaments" && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-5">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
              Create Tournament
            </h2>
            <form
              onSubmit={handleCreateTournament}
              className="space-y-3 text-xs"
            >
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">
                  Tournament Name
                </label>
                <input
                  type="text"
                  value={tourName}
                  onChange={(e) => setTourName(e.target.value)}
                  placeholder="Season 1 Qualifier"
                  required
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-zinc-100"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    MC Version
                  </label>
                  <input
                    type="text"
                    value={tourVersion}
                    onChange={(e) => setTourVersion(e.target.value)}
                    required
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-zinc-400">
                    Max Hours
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={72}
                    value={tourHours}
                    onChange={(e) => setTourHours(Number(e.target.value))}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">
                  Season (groups tournaments on the leaderboard, optional)
                </label>
                <input
                  type="text"
                  value={tourSeason}
                  onChange={(e) => setTourSeason(e.target.value)}
                  placeholder="S1"
                  maxLength={40}
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>World Seed (hashed with SHA-256)</span>
                  <button
                    type="button"
                    onClick={() =>
                      setTourSeed(`seed-${crypto.randomUUID().slice(0, 12)}`)
                    }
                    className="text-emerald-400 hover:underline"
                  >
                    Generate random
                  </button>
                </div>
                <input
                  type="text"
                  value={tourSeed}
                  onChange={(e) => setTourSeed(e.target.value)}
                  placeholder="secret-world-seed-2026"
                  required
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-zinc-100"
                />
              </div>
              <button
                type="submit"
                className="w-full rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-500"
              >
                Create Tournament
              </button>
            </form>
          </section>

          <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-7">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
              Existing Tournaments
            </h2>
            <div className="space-y-2 text-xs">
              {tournaments.map((t) => (
                <div
                  key={t.id}
                  className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-zinc-100">
                      {t.name}
                    </span>
                    <span className="font-mono text-[11px] text-emerald-300">
                      {t.id} · MC {t.version}
                    </span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[10px] text-zinc-500">
                    seed_hash: {t.seed_hash}
                  </p>
                </div>
              ))}
              {tournaments.length === 0 && (
                <p className="text-zinc-500">No tournaments created yet.</p>
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: DISPUTES */}
      {tab === "disputes" && (
        <section className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Dispute Queue
          </h2>
          {disputes.map((d) => {
            const isOpen = d.status.toLowerCase() === "open";
            return (
              <div
                key={d.id}
                className={`rounded-lg border p-3 text-xs ${
                  isOpen
                    ? "border-amber-500/40 bg-amber-950/15"
                    : "border-zinc-800 bg-zinc-900/40"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono">
                    <span className="font-bold text-zinc-100">
                      Dispute #{d.id}
                    </span>
                    <Link
                      href={`/matches/${d.match_id}`}
                      className="text-emerald-400 hover:underline"
                    >
                      {d.match_id}
                    </Link>
                    <span className="text-zinc-500">
                      by {d.opened_by ?? "system"}
                    </span>
                  </div>
                  <span
                    className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                      isOpen
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {d.status}
                  </span>
                </div>

                <p className="mt-2 text-zinc-200">{d.reason}</p>

                {isOpen ? (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={rulings[d.id] ?? ""}
                      onChange={(e) =>
                        setRulings((prev) => ({
                          ...prev,
                          [d.id]: e.target.value,
                        }))
                      }
                      placeholder="Ruling note (logged to disputes.resolution)"
                      className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100"
                    />
                    <button
                      onClick={() => handleResolveDispute(d.id, "resolved")}
                      className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500"
                    >
                      Resolve & Rescore
                    </button>
                    <button
                      onClick={() => handleResolveDispute(d.id, "dismissed")}
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800"
                    >
                      Dismiss
                    </button>
                  </div>
                ) : (
                  d.resolution && (
                    <p className="mt-2 font-mono text-[11px] text-zinc-400">
                      Resolution: {d.resolution}
                    </p>
                  )
                )}
              </div>
            );
          })}
          {disputes.length === 0 && (
            <p className="text-xs text-zinc-500">No disputes filed.</p>
          )}
        </section>
      )}

      {/* TAB 4: AUDIT LOG */}
      {tab === "audit" && (
        <section className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Admin Audit Log
          </h2>
          <table className="w-full text-left font-mono text-xs">
            <thead className="border-b border-zinc-800 text-zinc-400">
              <tr>
                <th className="py-2 pr-3">ID</th>
                <th className="py-2 pr-3">Timestamp</th>
                <th className="py-2 pr-3">Actor</th>
                <th className="py-2 pr-3">Action</th>
                <th className="py-2">Target</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900 text-[11px]">
              {audit.map((a) => (
                <tr key={a.id}>
                  <td className="py-2 pr-3 text-zinc-500">#{a.id}</td>
                  <td className="py-2 pr-3 text-zinc-400">
                    {a.ts ?? a.created_at ?? "—"}
                  </td>
                  <td className="py-2 pr-3 text-zinc-300">{a.actor}</td>
                  <td className="py-2 pr-3 text-emerald-300">{a.action}</td>
                  <td className="py-2 text-zinc-200">{a.target}</td>
                </tr>
              ))}
              {audit.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-zinc-500">
                    No audit entries yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      )}
    </main>
  );
}
