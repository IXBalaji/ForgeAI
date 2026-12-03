import { Suspense } from "react";
import { LogsView } from "@/components/logs-view";

export const metadata = { title: "Cycle logs — ForgeAI" };

export default function LogsPage() {
  return (
    <Suspense fallback={<main className="page page--wide"><p className="muted-text" role="status">Loading…</p></main>}>
      <LogsView />
    </Suspense>
  );
}
