export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:8000";
export const GATEWAY_URL = process.env.NEXT_PUBLIC_GATEWAY_URL ?? "http://127.0.0.1:8002";
export const GATEWAY_WS = process.env.NEXT_PUBLIC_GATEWAY_WS ?? "ws://127.0.0.1:8002";

export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function normalizeDimension(world?: string | null): "overworld" | "nether" | "end" {
  const raw = (world ?? "world").toLowerCase();
  if (raw.includes("nether")) return "nether";
  if (raw.includes("end")) return "end";
  return "overworld";
}