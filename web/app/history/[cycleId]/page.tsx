import Link from "next/link";
import { notFound } from "next/navigation";
import { getCycleHistory, isValidCycleId } from "@/lib/history";
import type { CycleHistory } from "@/lib/history-types";
import { CycleHistoryView } from "@/components/history/cycle-history-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cycle history — ForgeAI" };

export default async function CycleHistoryPage({ params }: { params: Promise<{ cycleId: string }> }) {
  const { cycleId } = await params;
  if (!isValidCycleId(cycleId)) notFound();

  let history: CycleHistory | null = null;
  try {
    history = await getCycleHistory(cycleId);
  } catch (err) {
    console.error("[history] getCycleHistory failed:", err instanceof Error ? err.message : err);
    return (
      <main className="container">
        <p role="alert">Cycle history could not be loaded. Check that the database is reachable and migrated.</p>
        <Link href="/history">← All cycles</Link>
      </main>
    );
  }
  if (!history) notFound();
  return <CycleHistoryView initial={history} />;
}
