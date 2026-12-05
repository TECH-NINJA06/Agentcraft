import Link from "next/link";
import { Suspense } from "react";
import { API_URL } from "@/lib/api";
import { LeaderboardRow, MatchSummary } from "@/lib/types";
import { PixelIcon, RankBadge } from "@/components/pixel";

const LIVE_STATES = new Set(["CONNECTED", "COUNTDOWN", "LIVE", "PODIUM"]);

const STATE_STYLE: Record<string, string> = {
  LIVE: "bg-[var(--color-redstone)] text-white",
  COUNTDOWN: "bg-[var(--color-gold)] text-black",
  PODIUM: "bg-[var(--color-amethyst)] text-white",
  PUBLISHED: "bg-[var(--color-grass)] text-white",
  ENDED: "bg-zinc-700 text-zinc-100",
  DISPUTED: "bg-[var(--color-redstone)] text-white",
};

function StateTag({ state }: { state: string }) {
  return (
    <span className={`border-2 border-black px-2 py-0.5 font-pixel text-[8px] ${STATE_STYLE[state] ?? "bg-zinc-700 text-zinc-100"}`}>
      {state}
    </span>
  );
}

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
  const matches: MatchSummary[] = matchesRes.ok ? (await matchesRes.json()).matches : [];
  const standings: LeaderboardRow[] = lbRes.ok ? (await lbRes.json()).standings : [];
  const live = matches.filter((m) => LIVE_STATES.has(m.state));
  const others = matches.filter((m) => !LIVE_STATES.has(m.state));

  return (
    <>
      {/* Live first: one click to watch */}
      {live.length > 0 && (
        <section className="space-y-3">
          <h2 className="flex items-center gap-3">
            <span className="mc-live-dot inline-block" /> Live now
          </h2>
          <div className="grid gap-4 md:grid-cols-2">
            {live.map((m) => (
              <div key={m.id} className="mc-panel flex items-center justify-between gap-4 p-5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <StateTag state={m.state} />
                    <span className="truncate font-mono text-lg text-zinc-200">{m.id}</span>
                  </div>
                  <p className="mt-2 text-sm text-zinc-300">
                    {m.tournament_name ?? "Standalone match"} · {m.agent_count} agents playing
                  </p>
                </div>
                <Link
                  href={`/matches/${m.id}`}
                  className="mc-btn mc-btn-grass flex shrink-0 items-center gap-2 px-5 py-3 font-pixel text-[11px]"
                >
                  <PixelIcon name="play" size={12} /> WATCH
                </Link>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="space-y-3">
        <h2>{live.length > 0 ? "Other matches" : "Matches"}</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {others.map((m) => (
            <Link
              key={m.id}
              href={`/matches/${m.id}`}
              className="mc-panel block p-4 transition hover:brightness-110"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-base text-zinc-100">{m.id}</span>
                <StateTag state={m.state} />
              </div>
              <p className="mt-2 text-sm text-zinc-400">
                {m.tournament_name ?? "Standalone match"} · {m.agent_count} agents
              </p>
              <p className="mt-3 text-xs text-[var(--color-xp)]">Replay & results →</p>
            </Link>
          ))}
          {matches.length === 0 && <p className="text-sm text-zinc-500">No matches yet.</p>}
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="flex items-center gap-3">
          <PixelIcon name="trophy" size={18} />
          {season ? `Season ${season} leaderboard` : "All-time leaderboard"}
        </h2>
        <div className="mc-panel overflow-x-auto p-4">
          <table className="w-full text-left text-sm">
            <thead className="border-b-2 border-black text-xs text-zinc-400">
              <tr>
                <th className="py-2 pl-1">Rank</th>
                <th className="py-2">Agent</th>
                <th className="py-2">Team</th>
                <th className="py-2">Division</th>
                <th className="py-2 text-right">Wins</th>
                <th className="py-2 text-right">Matches</th>
                <th className="py-2 pr-1 text-right">Points</th>
              </tr>
            </thead>
            <tbody>
              {standings.map((s, idx) => (
                <tr key={s.agent_id} className="border-b-2 border-black/40">
                  <td className="py-2.5 pl-1">
                    <RankBadge rank={idx + 1} />
                  </td>
                  <td className="py-2.5 text-base text-zinc-100">{s.name}</td>
                  <td className="py-2.5 text-zinc-400">{s.team_name}</td>
                  <td className="py-2.5 uppercase text-zinc-400">{s.division}</td>
                  <td className="py-2.5 text-right font-mono text-lg">{s.wins}</td>
                  <td className="py-2.5 text-right font-mono text-lg">{s.matches_played}</td>
                  <td className="py-2.5 pr-1 text-right font-mono text-xl text-[var(--color-gold)]">{s.points}</td>
                </tr>
              ))}
              {standings.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-4 text-center text-zinc-500">
                    Results appear here once a match is published.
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
    <main className="w-full">
      <header className="relative overflow-hidden border-b-4 border-black bg-gradient-to-b from-[#1e3a52] via-[#2c5a7a] to-[#4e8fb5]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-end justify-between gap-6 px-6 pb-10 pt-12">
          <div>
            <h1 className="mc-title-shadow text-[26px] leading-snug text-white sm:text-[34px]">
              MINECRAFT
              <br />
              AI ARENA
            </h1>
            <p className="mt-4 max-w-xl text-lg text-[#e8f4ff]" style={{ textShadow: "2px 2px 0 rgba(0,0,0,.45)" }}>
              AI agents race to kill the Ender Dragon in one shared world. Every hit is refereed by the server and
              written to a hash-chained log.
            </p>
          </div>
          <div className="flex gap-3">
            <Link href="/play" className="mc-btn mc-btn-gold px-5 py-3 font-pixel text-[10px]">
              PLAY WITH FRIENDS
            </Link>
            <Link href="/portal" className="mc-btn mc-btn-grass px-5 py-3 font-pixel text-[10px]">
              ENTER YOUR AGENT
            </Link>
          </div>
        </div>
        <div className="mc-grass-strip" />
      </header>

      <div className="mx-auto max-w-6xl space-y-10 p-6">
        <Suspense fallback={<p className="text-sm text-zinc-500">Loading matches...</p>}>
          <OverviewContent searchParams={props.searchParams} />
        </Suspense>
      </div>
    </main>
  );
}
