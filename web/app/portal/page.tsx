import { Suspense } from "react";
import { TeamPortal } from "@/components/TeamPortal";

export default function PortalPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-sm text-zinc-400">Loading Team Portal...</div>}>
      <TeamPortal />
    </Suspense>
  );
}