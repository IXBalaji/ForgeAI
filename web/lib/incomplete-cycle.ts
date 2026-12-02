/**
 * Web copy of the orchestrator's incomplete-cycle lookup
 * (src/orchestrator/incomplete-cycle.ts) against the web db schema. The pure
 * rules live in ./cycle-state (copy of src/orchestrator/cycle-state.ts).
 * KEEP IN SYNC with those.
 *
 * A cycle is incomplete when its run crashed, failed or stalled: failedNode
 * set, or endedAt null while nothing runs it. The start route only calls this
 * after getActiveRun() said no run is alive (advisory lock free, no live
 * spawn), so every unended row belongs to a dead process.
 */

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { requireDb } from "./db";
import { iterationCycles, tickets } from "./schema";
import { STALLED_MESSAGE, STALLED_NODE, classifyCycles } from "./cycle-state";

export {
  ABANDONED_CATEGORY,
  STALLED_NODE,
  STALLED_MESSAGE,
  canContinue,
  classifyCycles,
  deriveCycleState,
  isAbandonedCycle,
  type ContinueVerdict,
  type CycleState,
} from "./cycle-state";

type Database = ReturnType<typeof requireDb>;
export type IterationCycleRow = typeof iterationCycles.$inferSelect;

const RECENT_FULL_CYCLES = 20;

/**
 * Latest incomplete full-mode cycle, or null. On the way: closes ghost rows
 * (unended rows with nothing to continue) and ends superseded older unended
 * cycles, recorded as stalled (failed) so they never read as completed.
 */
export async function findIncompleteCycle(database: Database): Promise<IterationCycleRow | null> {
  const unended = await database.select().from(iterationCycles).where(isNull(iterationCycles.endedAt));
  const recentFull = await database
    .select()
    .from(iterationCycles)
    .where(eq(iterationCycles.mode, "full"))
    .orderBy(desc(iterationCycles.startedAt))
    .limit(RECENT_FULL_CYCLES);

  const byId = new Map<string, IterationCycleRow>();
  for (const r of [...unended, ...recentFull]) byId.set(r.id, r);
  const rows = [...byId.values()];

  const ids = rows.map((r) => r.id);
  const ticketRows = ids.length > 0
    ? await database.select({ cycleId: tickets.cycleId }).from(tickets).where(inArray(tickets.cycleId, ids))
    : [];
  const ticketCounts = new Map<string, number>();
  for (const t of ticketRows) {
    if (t.cycleId) ticketCounts.set(t.cycleId, (ticketCounts.get(t.cycleId) ?? 0) + 1);
  }

  const { ghosts, incomplete, superseded } = classifyCycles(rows, ticketCounts);
  for (const g of ghosts) {
    console.log(`[start] Closing ghost cycle ${g.id} (mode ${g.mode}): unended, nothing running it, nothing to continue.`);
    await database
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(and(eq(iterationCycles.id, g.id), isNull(iterationCycles.endedAt)));
  }
  for (const old of superseded) {
    console.log(`[start] Ending superseded cycle ${old.id}: never ended, replaced by a newer cycle — recorded as stalled (failed).`);
    await database
      .update(iterationCycles)
      .set(
        old.failedNode
          ? { endedAt: new Date() }
          : { endedAt: new Date(), failedNode: STALLED_NODE, errorCategory: "transient", errorMessage: STALLED_MESSAGE, failedAt: new Date() },
      )
      .where(and(eq(iterationCycles.id, old.id), isNull(iterationCycles.endedAt)));
  }
  return incomplete;
}

/**
 * Records a stalled cycle (no live process, no failure record) as failed step
 * "process_stalled" / "transient". endedAt stays null: it never ended.
 */
export async function recordStalledFailure(database: Database, cycleId: string): Promise<void> {
  await database
    .update(iterationCycles)
    .set({
      failedNode: STALLED_NODE,
      errorCategory: "transient",
      errorMessage: STALLED_MESSAGE,
      errorRequestId: null,
      failedAt: new Date(),
    })
    .where(eq(iterationCycles.id, cycleId));
}
