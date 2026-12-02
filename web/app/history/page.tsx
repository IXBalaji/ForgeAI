import Link from "next/link";
import { sanitizeLogLine } from "@/lib/sanitize";
import { listCycles } from "@/lib/history";
import type { CycleSummary } from "@/lib/history-types";
import { CycleList } from "@/components/history/cycle-list";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cycle history — ForgeAI" };

export default async function HistoryPage() {
  let cycles: CycleSummary[] = [];
  let failed = false;
  try {
    cycles = await listCycles(50);
  } catch (err) {
    console.error("[history] listCycles failed:", sanitizeLogLine(err instanceof Error ? err.message : String(err)));
    failed = true;
  }
  return (
    <main className="container">
      <header className="page-header">
        <h1>Cycle history</h1>
        <p className="muted">Every remediation cycle with its agent steps and ticket status history.</p>
      </header>
      {failed ? (
        <p role="alert">Cycle history could not be loaded. Check that the database is reachable and migrated.</p>
      ) : (
        <CycleList cycles={cycles} />
      )}
      <p>
        <Link href="/">← Dashboard</Link>
      </p>
    </main>
  );
}
