import type { Metadata } from "next";
import { Suspense } from "react";
import { RoomLobby } from "@/components/RoomLobby";

export const metadata: Metadata = { title: "Match lobby · Minecraft AI Arena" };

async function LobbyContent({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  return <RoomLobby code={code.toUpperCase()} />;
}

export default function LobbyPage({ params }: { params: Promise<{ code: string }> }) {
  return (
    <Suspense fallback={<main className="mx-auto w-full max-w-5xl px-6 py-16 text-zinc-400">Loading the match…</main>}>
      <LobbyContent params={params} />
    </Suspense>
  );
}
