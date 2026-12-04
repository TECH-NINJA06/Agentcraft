import { MatchDashboard } from "@/components/MatchDashboard";

export default async function MatchPage({
  params,
}: {
  params: Promise<{ matchId: string }>;
}) {
  const { matchId } = await params;
  return <MatchDashboard matchId={matchId} />;
}