import { Suspense } from "react";
import { MatchDashboard } from "@/components/MatchDashboard";

async function MatchPageContent({
  params,
}: {
  params: Promise<{ matchId: string }>;
}) {
  const { matchId } = await params;
  return <MatchDashboard matchId={matchId} />;
}

export default function MatchPage({
  params,
}: {
  params: Promise<{ matchId: string }>;
}) {
  return (
    <Suspense
      fallback={<div className="p-8 text-center text-sm text-zinc-400">Loading match...</div>}
    >
      <MatchPageContent params={params} />
    </Suspense>
  );
}