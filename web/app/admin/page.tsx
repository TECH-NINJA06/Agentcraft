import { Suspense } from "react";
import { AdminConsole } from "@/components/AdminConsole";

export default function AdminPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-sm text-zinc-400">Loading Admin Ops...</div>}>
      <AdminConsole />
    </Suspense>
  );
}