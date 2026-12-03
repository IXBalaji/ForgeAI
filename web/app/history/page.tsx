import { sanitizeLogLine } from "@/lib/sanitize";
import { listCycles } from "@/lib/history";
import type { CycleSummary } from "@/lib/history-types";
import { HistoryView } from "@/components/history/history-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cycle history — ForgeAI" };

export default async function HistoryPage() {
  let cycles: CycleSummary[] = [];
  let failed = false;
  try {
    cycles = await listCycles(200);
  } catch (err) {
    console.error("[history] listCycles failed:", sanitizeLogLine(err instanceof Error ? err.message : String(err)));
    failed = true;
  }
  if (failed) {
    return (
      <main className="page">
        <div className="page-head">
          <div className="page-head__text">
            <h1>Cycle history</h1>
          </div>
        </div>
        <p role="alert" className="notice notice--danger">
          Cycle history could not be loaded. Check that the database is reachable and migrated.
        </p>
      </main>
    );
  }
  return <HistoryView cycles={cycles} />;
}
