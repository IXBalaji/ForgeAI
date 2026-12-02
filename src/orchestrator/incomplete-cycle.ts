/**
 * Incomplete cycles are continued, not duplicated (spec Part 3).
 *
 * A cycle is COMPLETE only when it ended normally: endedAt set and no failure
 * record. It is INCOMPLETE when its run crashed, failed or stalled:
 *   - failedNode set (a failed run, ended or not), or
 *   - endedAt null while no process is running it (the single-run lock is
 *     free — Postgres drops it when the holder dies, spec Part 4).
 *
 * Starting a full run while the latest full-mode cycle is incomplete continues
 * that cycle (same id, Epic and tickets) through the resume path instead of
 * creating a new cycle with new tickets. "Start fresh" abandons it instead.
 *
 * How a continue is routed (continueIncompleteCycle):
 *   - failedNode set → canResume decides; ok → resumeCycle (checkpoint state
 *     decides "continue the thread" vs "normal run of the same cycle").
 *   - no failure record (the process died without recording one) → the stall
 *     is recorded first as failedNode "process_stalled", errorCategory
 *     "transient" (endedAt stays null — it never ended), then the same resume
 *     path runs.
 *   - canResume refuses (permanent error, no --force) → IncompleteCycleBlockedError;
 *     a new cycle is NOT started silently.
 */
import { desc, eq, and, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { iterationCycles, tickets } from "../db/schema.js";
import { logAudit } from "../lib/audit-log.js";
import { logger } from "../lib/logger.js";
import { closeCycleEpic } from "./close-epic.js";
import { ABANDONED_CATEGORY, canResume, resumeCycle } from "./resume.js";
import type { CompiledCycleGraph } from "./graph.js";

export type IterationCycleRow = typeof iterationCycles.$inferSelect;

/** failedNode recorded for a cycle whose process died without recording a failure. */
export const STALLED_NODE = "process_stalled";
export const STALLED_MESSAGE =
  "The process running this cycle stopped without recording a failure (crash, kill or restart).";

/** How many recent full-mode cycles are inspected for "the previous cycle". */
const RECENT_FULL_CYCLES = 20;

/** A new run found an incomplete cycle it may not continue (canResume refused). */
export class IncompleteCycleBlockedError extends Error {
  constructor(
    readonly cycleId: string,
    readonly reason: string,
  ) {
    super(
      `Cannot continue incomplete cycle ${cycleId}: ${reason} Or run with --fresh to abandon cycle ${cycleId} and start a new cycle.`,
    );
    this.name = "IncompleteCycleBlockedError";
  }
}

type ClassifiableRow = Pick<
  IterationCycleRow,
  "id" | "mode" | "startedAt" | "endedAt" | "epicKey" | "failedNode" | "errorCategory"
>;

/**
 * Pure decision over cycle rows (the caller has established that no run is
 * alive, i.e. the single-run lock is free or held by the caller):
 * - ghosts: unended rows with nothing to continue — any scan/triage-mode row,
 *   and full-mode rows with no Epic, no tickets and no failure record (a child
 *   that lost the lock race, or died before doing anything).
 * - incomplete: the latest full-mode cycle that has work (Epic, tickets or a
 *   failure record), when it is incomplete and not abandoned. A completed
 *   latest cycle supersedes older incomplete ones (they are not resurrected).
 */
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
 * Returns the latest incomplete full-mode cycle, or null. Closes ghost rows
 * (sets endedAt) on the way and logs them.
 *
 * PRECONDITION: the caller holds the single-run lock. Liveness then needs no
 * probe — isRunLockHeld() would only see the caller's own lock — because no
 * other run can be alive, so every unended row belongs to a dead process.
 */
export async function findIncompleteCycle(opts: { excludeCycleId?: string } = {}): Promise<IterationCycleRow | null> {
  const unended = await db.select().from(iterationCycles).where(isNull(iterationCycles.endedAt));
  const recentFull = await db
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
    ? await db.select({ cycleId: tickets.cycleId }).from(tickets).where(inArray(tickets.cycleId, ids))
    : [];
  const ticketCounts = new Map<string, number>();
  for (const t of ticketRows) {
    if (t.cycleId) ticketCounts.set(t.cycleId, (ticketCounts.get(t.cycleId) ?? 0) + 1);
  }

  const { ghosts, incomplete } = classifyCycles(rows, ticketCounts, opts);
  for (const g of ghosts) {
    logger.info(
      "orchestrate",
      `Closing ghost cycle ${g.id} (mode ${g.mode}): it never ended but nothing is running it and it has nothing to continue.`,
    );
    await db
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(and(eq(iterationCycles.id, g.id), isNull(iterationCycles.endedAt)));
  }
  return incomplete;
}

/**
 * Abandons an incomplete cycle ("start fresh"): closes its Epic with an
 * "abandoned" comment, sets endedAt, marks it abandoned (errorCategory, so it
 * is never continued or resumed) and audits `cycle.abandoned`. Tickets are
 * left untouched. Idempotent.
 */
export async function abandonCycle(cycleId: string): Promise<void> {
  const [cycle] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
  if (!cycle) throw new Error(`No iteration_cycles row found for id ${cycleId}`);
  if (cycle.endedAt && cycle.errorCategory === ABANDONED_CATEGORY) return;

  await closeCycleEpic(cycleId, "abandoned");
  await db
    .update(iterationCycles)
    .set({ endedAt: cycle.endedAt ?? new Date(), errorCategory: ABANDONED_CATEGORY })
    .where(eq(iterationCycles.id, cycleId));
  logger.warn("orchestrate", `Abandoned incomplete cycle ${cycleId} — starting a fresh cycle; its tickets are left as they are.`);
  await logAudit({
    cycleId,
    action: "cycle.abandoned",
    actor: "orchestrator",
    entityType: "cycle",
    entityId: cycleId,
    details: {
      epicKey: cycle.epicKey,
      failedNode: cycle.failedNode,
      errorCategory: cycle.errorCategory,
      wasEnded: !!cycle.endedAt,
    },
    status: "success",
  });
}

export interface ContinueOptions {
  /** Continue despite a permanent error (the cause has been fixed). */
  force?: boolean;
  /** Test seam: supplies the compiled graph. */
  compileGraph?: () => Promise<CompiledCycleGraph>;
}

/**
 * Continues an incomplete cycle through the resume path. Caller holds the
 * single-run lock. See the module comment for the routing.
 */
export async function continueIncompleteCycle(cycle: IterationCycleRow, opts: ContinueOptions = {}): Promise<void> {
  let row = cycle;
  if (!row.failedNode) {
    const stalled = {
      failedNode: STALLED_NODE,
      errorCategory: "transient",
      errorMessage: STALLED_MESSAGE,
      errorRequestId: null,
      failedAt: new Date(),
    };
    // endedAt stays null: the cycle never ended, it stalled.
    await db.update(iterationCycles).set(stalled).where(eq(iterationCycles.id, row.id));
    row = { ...row, ...stalled };
    logger.warn("orchestrate", `Cycle ${row.id} stalled (no live process, no failure recorded) — recorded as failed step "${STALLED_NODE}".`);
  }

  const verdict = canResume(row, { force: opts.force });
  if (!verdict.ok) {
    const err = new IncompleteCycleBlockedError(row.id, verdict.reason);
    logger.error("orchestrate", err.message);
    throw err;
  }

  logger.info("orchestrate", `Continuing incomplete cycle ${row.id} (failed step ${row.failedNode}) instead of starting a new cycle.`);
  await resumeCycle(row.id, { force: opts.force, compileGraph: opts.compileGraph, runLockHeld: true });
}
