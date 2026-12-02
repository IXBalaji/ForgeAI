import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { iterationCycles } from "../db/schema.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { logger } from "../lib/logger.js";
import { executeCycleRun, takeRunLock, type CompiledCycleGraph, type CycleMode } from "./graph.js";

type CycleRow = typeof iterationCycles.$inferSelect;
type ResumableFields = Pick<CycleRow, "failedNode" | "errorCategory" | "errorMessage" | "endedAt"> & { id?: string };

/**
 * errorCategory of a cycle abandoned by "start fresh" (see incomplete-cycle.ts).
 * Keeps failed_node/error_message for history while marking the cycle as not
 * to be continued.
 */
export const ABANDONED_CATEGORY = "abandoned";

export type ResumeVerdict = { ok: true } | { ok: false; reason: string };

/**
 * `force` bypasses only the permanent-error refusal (the operator says the
 * cause is fixed); cycles with no recorded failure are always refused.
 */
export function canResume(cycle: ResumableFields, opts: { force?: boolean } = {}): ResumeVerdict {
  const label = cycle.id ? `Cycle ${cycle.id}` : "Cycle";
  if (cycle.errorCategory === ABANDONED_CATEGORY) {
    return { ok: false, reason: `${label} was abandoned (a fresh cycle was started instead) — there is nothing to resume.` };
  }
  if (!cycle.failedNode) {
    if (cycle.endedAt) return { ok: false, reason: `${label} completed normally — there is nothing to resume.` };
    return { ok: false, reason: `${label} has no recorded failed step — there is nothing to resume.` };
  }
  if (cycle.errorCategory === "permanent" && !opts.force) {
    return {
      ok: false,
      reason: `${label} failed at step "${cycle.failedNode}" with a permanent error: ${cycle.errorMessage ?? "(no message)"}. Fix the cause first (e.g. credentials, configuration or the request itself), then re-run with --force once the cause is fixed.`,
    };
  }
  return { ok: true };
}

export interface ResumeOptions {
  /** Resume despite a permanent error (the cause has been fixed). */
  force?: boolean;
  /** Test seam: supplies the compiled graph. */
  compileGraph?: () => Promise<CompiledCycleGraph>;
  /**
   * The caller already holds the single-run lock (e.g. a new run continuing an
   * incomplete cycle, which took the lock before inspecting cycles).
   */
  runLockHeld?: boolean;
}

/**
 * Continues a failed cycle from the step that failed (same cycle id, same
 * Epic, same LangGraph thread). Refuses with the canResume reason. The epic
 * is reopened and the failure record cleared only once the checkpoint check
 * decided the cycle runs again, so a resume that fails in setup keeps the
 * original failed step. The single-run lock is taken before anything else
 * (the row is read and validated under it); a blocked resume throws
 * RunLockError and changes nothing.
 */
export async function resumeCycle(cycleId: string, opts: ResumeOptions = {}): Promise<void> {
  const lock = opts.runLockHeld ? null : await takeRunLock(cycleId);
  try {
    await resumeCycleLocked(cycleId, opts);
  } finally {
    await lock?.release();
  }
}

async function resumeCycleLocked(cycleId: string, opts: ResumeOptions): Promise<void> {
  const [cycle] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
  if (!cycle) throw new Error(`No iteration_cycles row found for id ${cycleId}`);

  const verdict = canResume(cycle, { force: opts.force });
  if (!verdict.ok) throw new Error(verdict.reason);
  if (opts.force && cycle.errorCategory === "permanent") {
    logger.warn(
      "orchestrate",
      `Forcing resume of cycle ${cycleId} despite a permanent error at step "${cycle.failedNode}" (${cycle.errorMessage ?? "no message"}) — operator says the cause is fixed.`,
    );
  }

  const beforeRun = async () => {
    if (cycle.epicClosedAt && cycle.epicKey) {
      try {
        await getTrackerProvider().transitionTicket(cycle.epicKey, "To Do");
        logger.info("orchestrate", `Reopened epic ${cycle.epicKey} for resumed cycle ${cycleId}.`);
      } catch (err) {
        logger.warn("orchestrate", `Could not reopen epic ${cycle.epicKey} for cycle ${cycleId}: ${(err as Error)?.message?.slice(0, 200) ?? err}`);
      }
    }
    // endedAt was stamped by the failure path's finally — the cycle is running again.
    await db
      .update(iterationCycles)
      .set({
        failedNode: null,
        errorCategory: null,
        errorMessage: null,
        errorRequestId: null,
        failedAt: null,
        endedAt: null,
        epicClosedAt: null,
      })
      .where(eq(iterationCycles.id, cycleId));
  };

  await executeCycleRun(cycleId, (cycle.mode as CycleMode | null) ?? "full", {
    resume: { failedNode: cycle.failedNode, beforeRun },
    compileGraph: opts.compileGraph,
    runLockHeld: true,
  });
}
