import Link from "next/link";
import { Suspense } from "react";
import { API_URL } from "@/lib/api";
import { LeaderboardRow, MatchSummary } from "@/lib/types";

async function OverviewContent({
  searchParams,
}: {
  searchParams: PageProps<"/">["searchParams"];
}) {
  // ?season=S1 shows one season's standings; without it, every published match counts.
  const { season: seasonParam } = await searchParams;
  const season = typeof seasonParam === "string" && seasonParam.trim() ? seasonParam.trim() : null;
  const [matchesRes, lbRes] = await Promise.all([
    fetch(`${API_URL}/v1/matches`, { cache: "no-store" }),
    fetch(
      `${API_URL}/v1/leaderboard${season ? `?season=${encodeURIComponent(season)}` : ""}`,
      { cache: "no-store" },
    ),
  ]);
  const matches: MatchSummary[] = matchesRes.ok
    ? (await matchesRes.json()).matches
    : [];
  const standings: LeaderboardRow[] = lbRes.ok
    ? (await lbRes.json()).standings
    : [];

  return (
    <>
      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
          Matches
        </h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {matches.map((m) => (
            <Link
              key={m.id}
              href={`/matches/${m.id}`}
              className="rounded-xl border border-zinc-800 bg-zinc-950 p-4 transition hover:border-emerald-500/50"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm font-semibold">{m.id}</span>
                <span className="rounded bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
                  {m.state}
                </span>
              </div>
              <p className="mt-2 text-xs text-zinc-400">
                {m.tournament_name ?? "Standalone Match"} · {m.agent_count}{" "}
                agents
              </p>
            </Link>
          ))}
          {matches.length === 0 && (
            <p className="text-sm text-zinc-500">
              No matches found in Postgres yet.
            </p>
          )}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-300">
          {season ? `Season ${season} Leaderboard` : "All-Time Leaderboard"} (Published Matches)
        </h2>
        <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-zinc-800 text-xs text-zinc-400">
              <tr>
                <th className="py-2">#</th>
                <th className="py-2">Agent</th>
                <th className="py-2">Team</th>
                <th className="py-2">Division</th>
                <th className="py-2 text-right">Wins</th>
                <th className="py-2 text-right">Matches</th>
                <th className="py-2 text-right">Points</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-900 text-xs">
              {standings.map((s, idx) => (
                <tr key={s.agent_id}>
                  <td className="py-2 font-mono text-zinc-400">{idx + 1}</td>
                  <td className="py-2 font-medium text-zinc-100">{s.name}</td>
                  <td className="py-2 text-zinc-400">{s.team_name}</td>
                  <td className="py-2 uppercase text-zinc-400">{s.division}</td>
                  <td className="py-2 text-right font-mono">{s.wins}</td>
                  <td className="py-2 text-right font-mono">
                    {s.matches_played}
                  </td>
                  <td className="py-2 text-right font-mono font-bold text-emerald-300">
                    {s.points}
                  </td>
                </tr>
              ))}
              {standings.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-4 text-center text-zinc-500">
                    Publish a match via the Admin API to populate the
                    leaderboard.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

export default function HomePage(props: PageProps<"/">) {
  return (
    <main className="mx-auto max-w-6xl space-y-8 p-6 text-zinc-100">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            Minecraft AI Arena
          </h1>
          <p className="mt-1 text-sm text-zinc-400">
            Live multi-agent matches verified by hash-chained referee logs.
          </p>
        </div>
        <nav className="flex items-center gap-2 text-xs font-medium">
          <Link
            href="/portal"
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-white hover:bg-emerald-500"
          >
            Team Portal
          </Link>
          <Link
            href="/admin"
            className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800"
          >
            Admin Ops
          </Link>
        </nav>
      </header>

      <Suspense
        fallback={<p className="text-sm text-zinc-500">Loading matches...</p>}
      >
        <OverviewContent searchParams={props.searchParams} />
      </Suspense>
    </main>
  );
}
