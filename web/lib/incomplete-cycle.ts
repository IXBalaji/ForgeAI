/**
 * Web copy of the orchestrator's incomplete-cycle decision
 * (src/orchestrator/incomplete-cycle.ts + canResume in src/orchestrator/resume.ts),
 * against the web db schema. KEEP IN SYNC with those.
 *
 * A cycle is incomplete when its run crashed, failed or stalled: failedNode
 * set, or endedAt null while nothing runs it. The start route only calls this
 * after getActiveRun() said no run is alive (advisory lock free, no live
 * spawn), so every unended row belongs to a dead process.
 */

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { requireDb } from "./db";
import { iterationCycles, tickets } from "./schema";

type Database = ReturnType<typeof requireDb>;
export type IterationCycleRow = typeof iterationCycles.$inferSelect;

export const STALLED_NODE = "process_stalled";
export const STALLED_MESSAGE =
  "The process running this cycle stopped without recording a failure (crash, kill or restart).";
export const ABANDONED_CATEGORY = "abandoned";
const RECENT_FULL_CYCLES = 20;

type ClassifiableRow = Pick<
  IterationCycleRow,
  "id" | "mode" | "startedAt" | "endedAt" | "epicKey" | "failedNode" | "errorCategory"
>;

/** Copy of classifyCycles in src/orchestrator/incomplete-cycle.ts. */
export function classifyCycles<R extends ClassifiableRow>(
  rows: R[],
  ticketCounts: ReadonlyMap<string, number>,
  opts: { excludeCycleId?: string } = {},
): { ghosts: R[]; incomplete: R | null } {
  const candidates = rows.filter((r) => r.id !== opts.excludeCycleId);
  const hasWork = (r: R) => !!r.epicKey || !!r.failedNode || (ticketCounts.get(r.id) ?? 0) > 0;
  const ghosts = candidates.filter((r) => !r.endedAt && (r.mode !== "full" || !hasWork(r)));
  const latest = candidates
    .filter((r) => r.mode === "full" && hasWork(r))
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())[0];
  const incomplete =
    latest && latest.errorCategory !== ABANDONED_CATEGORY && (!latest.endedAt || !!latest.failedNode) ? latest : null;
  return { ghosts, incomplete };
}

/**
 * Latest incomplete full-mode cycle, or null. Closes ghost rows (unended rows
 * with nothing to continue: scan/triage-mode, or full-mode with no Epic, no
 * tickets and no failure record) on the way.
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

  const { ghosts, incomplete } = classifyCycles(rows, ticketCounts);
  for (const g of ghosts) {
    console.log(`[start] Closing ghost cycle ${g.id} (mode ${g.mode}): unended, nothing running it, nothing to continue.`);
    await database
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(and(eq(iterationCycles.id, g.id), isNull(iterationCycles.endedAt)));
  }
  return incomplete;
}

export type ContinueVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Copy of canResume in src/orchestrator/resume.ts for an incomplete cycle
 * (a stalled cycle without a failure record is continuable: it is recorded as
 * a transient "process_stalled" failure first).
 */
export function canContinue(
  cycle: Pick<IterationCycleRow, "id" | "failedNode" | "errorCategory" | "errorMessage">,
  opts: { force?: boolean } = {},
): ContinueVerdict {
  if (cycle.errorCategory === ABANDONED_CATEGORY) {
    return { ok: false, reason: `Cycle ${cycle.id} was abandoned (a fresh cycle was started instead) — there is nothing to resume.` };
  }
  if (cycle.failedNode && cycle.errorCategory === "permanent" && !opts.force) {
    return {
      ok: false,
      reason: `Cycle ${cycle.id} failed at step "${cycle.failedNode}" with a permanent error: ${cycle.errorMessage ?? "(no message)"}. Fix the cause first (e.g. credentials, configuration or the request itself), then continue with force once the cause is fixed — or start fresh to abandon this cycle.`,
    };
  }
  return { ok: true };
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
