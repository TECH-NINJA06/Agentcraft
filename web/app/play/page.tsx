import type { Metadata } from "next";
import { PlayHub } from "@/components/PlayHub";

export const metadata: Metadata = { title: "Play with friends · Minecraft AI Arena" };

export default function PlayPage() {
  return <PlayHub />;
}
