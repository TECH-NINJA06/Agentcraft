"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
import { PortalMeResponse, TournamentSummary } from "@/lib/types";
import { ConnectionCard } from "./ConnectionCard";

import { AFTER_LOGIN_KEY, GITHUB_CLIENT_ID, TOKEN_STORAGE_KEY } from "@/lib/session";

export function TeamPortal() {
  const searchParams = useSearchParams();
  const [token, setToken] = useState<string | null>(null);
  const [me, setMe] = useState<PortalMeResponse | null>(null);
  const [tournaments, setTournaments] = useState<TournamentSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Auth form
  const [devHandle, setDevHandle] = useState("harsh");
  const [devEmail, setDevEmail] = useState("");

  // Create team form
  const [teamName, setTeamName] = useState("");

  // Create agent form
  const [selectedTeamId, setSelectedTeamId] = useState("");
  const [agentName, setAgentName] = useState("");
  const [division, setDivision] = useState<"open" | "sealed">("open");
  const [mcUuid, setMcUuid] = useState("");
  const [modelDeclared, setModelDeclared] = useState("");
  const [imageRef, setImageRef] = useState("");

  // Tournament entry selection
  const [entryTournamentId, setEntryTournamentId] = useState("");

  // Match card expand states
  const [openConnMatch, setOpenConnMatch] = useState<string | null>(null);
  const [disputeMatchId, setDisputeMatchId] = useState<string | null>(null);
  const [disputeReason, setDisputeReason] = useState("");

  const flash = (kind: "ok" | "err", text: string) => setBanner({ kind, text });

  const loadWorkspace = useCallback(async (authToken: string) => {
    setLoading(true);
    try {
      const [meRes, tourRes] = await Promise.all([
        fetch(`${API_URL}/v1/me`, { headers: { Authorization: `Bearer ${authToken}` } }),
        fetch(`${API_URL}/v1/tournaments`),
      ]);
      if (meRes.status === 401) {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
        setToken(null);
        setMe(null);
        return;
      }
      if (!meRes.ok) throw new Error(`Failed to load profile (HTTP ${meRes.status})`);
      const meData: PortalMeResponse = await meRes.json();
      setMe(meData);
      if (meData.teams.length > 0) {
        setSelectedTeamId((prev) => prev || meData.teams[0].id);
      }
      if (tourRes.ok) {
        const tData = await tourRes.json();
        const list: TournamentSummary[] = tData.tournaments ?? [];
        setTournaments(list);
        if (list.length > 0) {
          setEntryTournamentId((prev) => prev || list[0].id);
        }
      }
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const exchangeCode = useCallback(
    async (code: string, email?: string) => {
      setLoading(true);
      setBanner(null);
      try {
        const res = await fetch(`${API_URL}/v1/auth/github`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, email: email?.trim() || null }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || `Auth failed (HTTP ${res.status})`);
        localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
        // Signed in from a match lobby: go back there.
        const back = localStorage.getItem(AFTER_LOGIN_KEY);
        if (back) {
          localStorage.removeItem(AFTER_LOGIN_KEY);
          if (back.startsWith("/")) {
            window.location.href = back;
            return;
          }
        }
        setToken(data.token);
        await loadWorkspace(data.token);
      } catch (err) {
        flash("err", err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    },
    [loadWorkspace]
  );

  // Hydrate token from localStorage or handle GitHub OAuth ?code= callback
  useEffect(() => {
    const oauthCode = searchParams.get("code");
    if (oauthCode) {
      window.history.replaceState({}, "", "/portal");
      exchangeCode(oauthCode);
      return;
    }
    const saved = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (saved) {
      setToken(saved);
      loadWorkspace(saved);
    }
  }, [searchParams, exchangeCode, loadWorkspace]);

  const handleDevLogin = async (e: FormEvent) => {
    e.preventDefault();
    if (!devHandle.trim()) return;
    await exchangeCode(`dev:${devHandle.trim()}`, devEmail);
  };

  const handleLogout = () => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setToken(null);
    setMe(null);
    setBanner(null);
  };

  const handleCreateTeam = async (e: FormEvent) => {
    e.preventDefault();
    if (!token || !teamName.trim()) return;
    try {
      const res = await fetch(`${API_URL}/v1/teams`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name: teamName.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      setTeamName("");
      setSelectedTeamId(data.id);
      flash("ok", `Created team "${data.name}" (${data.id}).`);
      await loadWorkspace(token);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateAgent = async (e: FormEvent) => {
    e.preventDefault();
    if (!token || !selectedTeamId || !agentName.trim()) return;
    try {
      const payload = {
        team_id: selectedTeamId,
        name: agentName.trim(),
        division,
        mc_uuid: mcUuid.trim() || null,
        model_declared: modelDeclared.trim() || null,
        image_ref: imageRef.trim() || null,
      };
      const res = await fetch(`${API_URL}/v1/agents`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      setAgentName("");
      setMcUuid("");
      setModelDeclared("");
      setImageRef("");
      flash("ok", `Registered agent "${payload.name}" (${data.id}).`);
      await loadWorkspace(token);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleVerifyAgent = async (agentId: string) => {
    if (!token) return;
    try {
      const res = await fetch(`${API_URL}/v1/agents/${agentId}/verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      flash(
        "ok",
        data.status === "verifying"
          ? `Agent ${agentId}: smoke test queued. The image runs against a dev server for 60 seconds; refresh in a few minutes.`
          : `Agent ${agentId} is ${data.status}.`,
      );
      await loadWorkspace(token);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleEnterTournament = async (agentId: string) => {
    if (!token || !entryTournamentId) return;
    try {
      const res = await fetch(`${API_URL}/v1/tournaments/${entryTournamentId}/entries`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ agent_id: agentId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      flash("ok", `Entered agent ${agentId} into match ${data.match_id}.`);
      await loadWorkspace(token);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  const handleFileDispute = async (e: FormEvent, matchId: string) => {
    e.preventDefault();
    if (!token || !disputeReason.trim()) return;
    try {
      const res = await fetch(`${API_URL}/v1/matches/${matchId}/disputes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ reason: disputeReason.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      setDisputeReason("");
      setDisputeMatchId(null);
      flash("ok", `Filed dispute #${data.id} on match ${matchId}.`);
      await loadWorkspace(token);
    } catch (err) {
      flash("err", err instanceof Error ? err.message : String(err));
    }
  };

  // Unauthenticated sign-in view
  if (!token || !me) {
    return (
      <main className="mx-auto max-w-md space-y-6 p-6 text-zinc-100">
        <header>
          <Link href="/" className="text-xs text-zinc-400 hover:text-zinc-200">
            ← Arena Overview
          </Link>
          <h1 className="mt-2 text-2xl font-bold tracking-tight">Competitor Portal</h1>
          <p className="mt-1 text-sm text-zinc-400">
            Manage teams, register Minecraft agents, and inspect live server credentials.
          </p>
        </header>

        {banner && (
          <div
            className={`rounded-lg border p-3 text-xs ${
              banner.kind === "ok"
                ? "border-emerald-500/40 bg-emerald-950/30 text-emerald-300"
                : "border-red-500/40 bg-red-950/30 text-red-300"
            }`}
          >
            {banner.text}
          </div>
        )}

        <form
          onSubmit={handleDevLogin}
          className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-950 p-5"
        >
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Local Dev Sign-In
          </h2>
          <div>
            <label className="mb-1 block text-xs text-zinc-400">Handle (`dev:` prefix added)</label>
            <input
              type="text"
              value={devHandle}
              onChange={(e) => setDevHandle(e.target.value)}
              placeholder="harsh"
              required
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-zinc-400">Email (optional)</label>
            <input
              type="email"
              value={devEmail}
              onChange={(e) => setDevEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {loading ? "Signing in..." : "Sign in to Team Portal"}
          </button>

          {GITHUB_CLIENT_ID && (
            <a
              href={`https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&scope=user:email`}
              className="block w-full rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-center text-sm font-medium text-zinc-200 hover:bg-zinc-800"
            >
              Continue with GitHub OAuth
            </a>
          )}
        </form>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6 text-zinc-100">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
        <div>
          <Link href="/" className="text-xs text-zinc-400 hover:text-zinc-200">
            ← Arena Overview
          </Link>
          <h1 className="mt-1 text-2xl font-bold tracking-tight">Team Portal</h1>
          <p className="font-mono text-xs text-zinc-400">
            Signed in as <span className="text-emerald-300">{me.user.github_id ?? me.user.id}</span>{" "}
            ({me.user.id})
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => loadWorkspace(token)}
            className="rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Refresh
          </button>
          <button
            onClick={handleLogout}
            className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:text-white"
          >
            Sign out
          </button>
        </div>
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
          <button onClick={() => setBanner(null)} className="ml-4 opacity-70 hover:opacity-100">
            ✕
          </button>
        </div>
      )}

      {/* Top row: Teams + Register Agent */}
      <div className="grid gap-6 lg:grid-cols-12">
        {/* Teams column */}
        <section className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-4">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Your Teams ({me.teams.length})
          </h2>

          <form onSubmit={handleCreateTeam} className="flex gap-2">
            <input
              type="text"
              value={teamName}
              onChange={(e) => setTeamName(e.target.value)}
              placeholder="New team name"
              required
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500"
            />
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              Create
            </button>
          </form>

          <ul className="space-y-2 text-xs">
            {me.teams.map((t) => (
              <li
                key={t.id}
                className="flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2"
              >
                <span className="font-medium text-zinc-100">{t.name}</span>
                <span className="font-mono text-[10px] text-zinc-500">{t.id}</span>
              </li>
            ))}
            {me.teams.length === 0 && (
              <li className="text-zinc-500">Create a team first to register agents.</li>
            )}
          </ul>
        </section>

        {/* Register Agent column */}
        <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 lg:col-span-8">
          <h2 className="mb-4 text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Register Agent
          </h2>

          <form onSubmit={handleCreateAgent} className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">Team</label>
              <select
                value={selectedTeamId}
                onChange={(e) => setSelectedTeamId(e.target.value)}
                required
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              >
                <option value="" disabled>
                  Select team...
                </option>
                {me.teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Agent Name (MC Username)
              </label>
              <input
                type="text"
                value={agentName}
                onChange={(e) => setAgentName(e.target.value)}
                placeholder="DragonSlayerBot"
                required
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">Division</label>
              <select
                value={division}
                onChange={(e) => setDivision(e.target.value as "open" | "sealed")}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              >
                <option value="open">Open (External Mineflayer / MC Client)</option>
                <option value="sealed">Sealed (Sandboxed OCI Container)</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">
                Declared Model (optional)
              </label>
              <input
                type="text"
                value={modelDeclared}
                onChange={(e) => setModelDeclared(e.target.value)}
                placeholder="llama-3.3-70b / scripted"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              />
            </div>

            {division === "open" ? (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] text-zinc-400">
                  Minecraft UUID (optional for offline dev, required to verify open division)
                </label>
                <input
                  type="text"
                  value={mcUuid}
                  onChange={(e) => setMcUuid(e.target.value)}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500"
                />
              </div>
            ) : (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[11px] text-zinc-400">
                  OCI Image Reference (required to verify sealed division)
                </label>
                <input
                  type="text"
                  value={imageRef}
                  onChange={(e) => setImageRef(e.target.value)}
                  placeholder="ghcr.io/your-org/agent:v1"
                  className="w-full rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-emerald-500"
                />
              </div>
            )}

            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={me.teams.length === 0}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                Register Agent
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Registered Agents Table + Tournament Entry */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
            Your Agents ({me.agents.length})
          </h2>
          {tournaments.length > 0 && (
            <div className="flex items-center gap-2 text-xs">
              <span className="text-zinc-400">Target tournament:</span>
              <select
                value={entryTournamentId}
                onChange={(e) => setEntryTournamentId(e.target.value)}
                className="rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200"
              >
                {tournaments.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.version})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 text-zinc-400">
              <tr>
                <th className="py-2 pr-3">Agent</th>
                <th className="py-2 pr-3">Team</th>
                <th className="py-2 pr-3">Division</th>
                <th className="py-2 pr-3">Model / Image</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900">
              {me.agents.map((a) => (
                <tr key={a.id}>
                  <td className="py-2.5 pr-3">
                    <div className="font-medium text-zinc-100">{a.name}</div>
                    <div className="font-mono text-[10px] text-zinc-500">{a.id}</div>
                  </td>
                  <td className="py-2.5 pr-3 text-zinc-300">{a.team_name}</td>
                  <td className="py-2.5 pr-3 uppercase text-zinc-400">{a.division}</td>
                  <td className="py-2.5 pr-3 font-mono text-[11px] text-zinc-400">
                    {a.model_declared ?? a.image_ref ?? "—"}
                  </td>
                  <td className="py-2.5 pr-3">
                    <span
                      className={`rounded px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        a.status === "verified"
                          ? "bg-emerald-500/20 text-emerald-300"
                          : a.status === "failed"
                            ? "bg-red-500/20 text-red-300"
                            : a.status === "verifying"
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-zinc-800 text-zinc-300"
                      }`}
                    >
                      {a.status ?? "registered"}
                    </span>
                    {a.verify_report && !a.verify_report.passed && (
                      <details className="mt-1 max-w-xs text-[10px] text-zinc-400">
                        <summary className="cursor-pointer">{a.verify_report.reason}</summary>
                        {a.verify_report.log_tail && a.verify_report.log_tail.length > 0 && (
                          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-2 font-mono">
                            {a.verify_report.log_tail.join("\n")}
                          </pre>
                        )}
                      </details>
                    )}
                  </td>
                  <td className="py-2.5 text-right">
                    <div className="flex justify-end gap-2">
                      {a.status !== "verified" && a.status !== "verifying" && (
                        <button
                          onClick={() => handleVerifyAgent(a.id)}
                          className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-200 hover:bg-zinc-800"
                        >
                          Verify
                        </button>
                      )}
                      {tournaments.length > 0 && (
                        <button
                          onClick={() => handleEnterTournament(a.id)}
                          className="rounded bg-indigo-600/25 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-600/40"
                        >
                          Enter Tournament
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {me.agents.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-4 text-center text-zinc-500">
                    No agents registered yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Assigned Matches + Connection Credentials + Dispute Filing */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
          Assigned Matches ({me.matches.length})
        </h2>

        <div className="space-y-3">
          {me.matches.map((m) => {
            const canDispute = ["ENDED", "DISPUTED", "PUBLISHED"].includes(m.state);
            const connOpen = openConnMatch === m.id;
            const disputeOpen = disputeMatchId === m.id;

            return (
              <div
                key={m.id}
                className="rounded-xl border border-zinc-800 bg-zinc-950 p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2.5">
                      <Link
                        href={`/matches/${m.id}`}
                        className="font-mono text-sm font-bold text-zinc-100 hover:text-emerald-400"
                      >
                        {m.id}
                      </Link>
                      <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                        {m.state}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-zinc-400">
                      {m.tournament_name ?? "Standalone Match"} · MC {m.version ?? "1.21.11"}
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-2 text-xs">
                    <Link
                      href={`/matches/${m.id}`}
                      className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800"
                    >
                      Spectate / Replay
                    </Link>
                    <button
                      onClick={() => setOpenConnMatch(connOpen ? null : m.id)}
                      className="rounded-lg bg-emerald-600/20 px-3 py-1.5 font-medium text-emerald-300 hover:bg-emerald-600/30"
                    >
                      {connOpen ? "Hide Connection" : "Connection Info"}
                    </button>
                    {canDispute && (
                      <button
                        onClick={() => setDisputeMatchId(disputeOpen ? null : m.id)}
                        className="rounded-lg border border-amber-500/40 bg-amber-950/20 px-3 py-1.5 text-amber-300 hover:bg-amber-950/40"
                      >
                        {disputeOpen ? "Cancel Dispute" : "File Dispute"}
                      </button>
                    )}
                  </div>
                </div>

                {connOpen && <ConnectionCard matchId={m.id} token={token} />}

                {disputeOpen && (
                  <form
                    onSubmit={(e) => handleFileDispute(e, m.id)}
                    className="mt-3 space-y-2 rounded-lg border border-amber-500/30 bg-amber-950/15 p-3"
                  >
                    <label className="block text-xs font-medium text-amber-200">
                      Dispute reason (cite event seq / tick if applicable)
                    </label>
                    <textarea
                      value={disputeReason}
                      onChange={(e) => setDisputeReason(e.target.value)}
                      rows={2}
                      required
                      placeholder="e.g., Contested dragon.lethal_hit at tick 4820 — crystal explosion credited wrong agent."
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-900 p-2 text-xs text-zinc-100 outline-none focus:border-amber-500"
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
                    >
                      Submit Dispute
                    </button>
                  </form>
                )}
              </div>
            );
          })}

          {me.matches.length === 0 && (
            <p className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-xs text-zinc-500">
              None of your agents are assigned to a match yet. Use &ldquo;Enter Tournament&rdquo; above or schedule a match from the Admin Console.
            </p>
          )}
        </div>
      </section>
    </main>
  );
}