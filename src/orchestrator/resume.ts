import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { iterationCycles } from "../db/schema.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { logger } from "../lib/logger.js";
import { executeCycleRun, type CompiledCycleGraph, type CycleMode } from "./graph.js";

type CycleRow = typeof iterationCycles.$inferSelect;
type ResumableFields = Pick<CycleRow, "failedNode" | "errorCategory" | "errorMessage" | "endedAt"> & { id?: string };

export type ResumeVerdict = { ok: true } | { ok: false; reason: string };

export function canResume(cycle: ResumableFields): ResumeVerdict {
  const label = cycle.id ? `Cycle ${cycle.id}` : "Cycle";
  if (!cycle.failedNode) {
    if (cycle.endedAt) return { ok: false, reason: `${label} completed normally — there is nothing to resume.` };
    return { ok: false, reason: `${label} has no recorded failed step — there is nothing to resume.` };
  }
  if (cycle.errorCategory === "permanent") {
    return {
      ok: false,
      reason: `${label} failed at step "${cycle.failedNode}" with a permanent error: ${cycle.errorMessage ?? "(no message)"}. Fix the cause first (e.g. credentials, configuration or the request itself); resuming would hit the same error.`,
    };
  }
  return { ok: true };
}

/**
 * Continues a failed cycle from the step that failed (same cycle id, same
 * Epic, same LangGraph thread). Refuses with the canResume reason.
 */
export async function resumeCycle(
  cycleId: string,
  deps: { compileGraph?: () => Promise<CompiledCycleGraph> } = {},
): Promise<void> {
  const [cycle] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
  if (!cycle) throw new Error(`No iteration_cycles row found for id ${cycleId}`);

  const verdict = canResume(cycle);
  if (!verdict.ok) throw new Error(verdict.reason);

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

  await executeCycleRun(cycleId, (cycle.mode as CycleMode | null) ?? "full", {
    resume: { failedNode: cycle.failedNode },
    compileGraph: deps.compileGraph,
  });
}
