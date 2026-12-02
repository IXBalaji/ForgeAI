/**
 * Web copy of src/orchestrator/cycle-state.ts (pure, DB-free cycle-state
 * rules) plus canContinue (copy of canResume in src/orchestrator/resume.ts).
 * KEEP IN SYNC — web/lib/cycle-state.test.ts runs both copies over the same
 * table of rows.
 *
 * ABANDONED-CYCLE CONTRACT: a cycle abandoned by "start fresh" (abandonCycle)
 * keeps failed_node / error_message for history and is marked by
 * error_category = "abandoned" (no schema column exists for it). Readers must
 * test it with isAbandonedCycle() BEFORE looking at failedNode — an abandoned
 * cycle is never "failed", never resumable and never continued.
 */

import { sanitizeLogLine } from "./sanitize";

export const ABANDONED_CATEGORY = "abandoned";

/** failedNode recorded for a cycle whose process died without recording a failure. */
export const STALLED_NODE = "process_stalled";
export const STALLED_MESSAGE =
  "The process running this cycle stopped without recording a failure (crash, kill or restart).";

/** Error name of IncompleteCycleBlockedError (matched by name in the DB-free CLI failure handler). */
export const INCOMPLETE_CYCLE_BLOCKED_ERROR_NAME = "IncompleteCycleBlockedError";

export interface CycleStateFields {
  endedAt: Date | string | null;
  failedNode: string | null;
  errorCategory: string | null;
}

/** True when the cycle was abandoned by "start fresh" (see the contract above). */
export function isAbandonedCycle(cycle: Pick<CycleStateFields, "errorCategory">): boolean {
  return cycle.errorCategory === ABANDONED_CATEGORY;
}

export type CycleState = "running" | "completed" | "failed" | "abandoned";

/**
 * State of a cycle as read from its row: abandoned wins over failed; a failure
 * record means failed; no endedAt means running (row-level only — liveness
 * needs the run lock); otherwise completed.
 */
export function deriveCycleState(cycle: CycleStateFields): CycleState {
  if (isAbandonedCycle(cycle)) return "abandoned";
  if (cycle.failedNode) return "failed";
  if (!cycle.endedAt) return "running";
  return "completed";
}

export interface ClassifiableCycle extends CycleStateFields {
  id: string;
  mode: string;
  startedAt: Date | string;
  epicKey: string | null;
}

/**
 * Decision over cycle rows when no run is alive (the single-run lock is free
 * or held by the caller):
 * - ghosts: unended rows with nothing to continue — any scan/triage-mode row,
 *   and full-mode rows with no Epic, no tickets and no failure record.
 * - incomplete: the latest full-mode cycle with work (Epic, tickets or a
 *   failure record), when it is not complete and not abandoned. A completed
 *   latest cycle supersedes older incomplete ones.
 * - superseded: older unended full-mode cycles with work that are not the
 *   latest — they crashed and will never be continued; callers record them as
 *   stalled and end them so they do not read as running forever.
 */
export function classifyCycles<R extends ClassifiableCycle>(
  rows: R[],
  ticketCounts: ReadonlyMap<string, number>,
  opts: { excludeCycleId?: string } = {},
): { ghosts: R[]; incomplete: R | null; superseded: R[] } {
  const candidates = rows.filter((r) => r.id !== opts.excludeCycleId);
  const hasWork = (r: R) => !!r.epicKey || !!r.failedNode || (ticketCounts.get(r.id) ?? 0) > 0;
  const ghosts = candidates.filter((r) => !r.endedAt && (r.mode !== "full" || !hasWork(r)));
  const withWork = candidates
    .filter((r) => r.mode === "full" && hasWork(r))
    .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  const latest = withWork[0];
  const incomplete =
    latest && !isAbandonedCycle(latest) && (!latest.endedAt || !!latest.failedNode) ? latest : null;
  const superseded = withWork.slice(1).filter((r) => !r.endedAt);
  return { ghosts, incomplete, superseded };
}

export type ContinueVerdict = { ok: true } | { ok: false; reason: string };

/**
 * Copy of canResume (src/orchestrator/resume.ts) for an incomplete cycle (a
 * stalled cycle without a failure record is continuable: it is recorded as a
 * transient "process_stalled" failure first).
 */
export function canContinue(
  cycle: { id: string; failedNode: string | null; errorCategory: string | null; errorMessage: string | null },
  opts: { force?: boolean } = {},
): ContinueVerdict {
  if (isAbandonedCycle(cycle)) {
    return { ok: false, reason: `Cycle ${cycle.id} was abandoned (a fresh cycle was started instead) — there is nothing to resume.` };
  }
  if (cycle.failedNode && cycle.errorCategory === "permanent" && !opts.force) {
    return {
      ok: false,
      reason: `Cycle ${cycle.id} failed at step "${cycle.failedNode}" with a permanent error: ${cycle.errorMessage === null ? "(no message)" : sanitizeLogLine(cycle.errorMessage)}. Fix the cause first (e.g. credentials, configuration or the request itself), then continue with force once the cause is fixed — or start fresh to abandon this cycle.`,
    };
  }
  return { ok: true };
}

/**
 * Web copy of canResume (src/orchestrator/resume.ts) for the explicit Resume
 * action: unlike canContinue (start route; a stalled cycle without a failure
 * record is continuable) a cycle with no recorded failure is always refused.
 * `force` bypasses only the permanent-error refusal; abandoned is never resumable.
 */
export function canResumeCycle(
  cycle: { id: string; failedNode: string | null; errorCategory: string | null; errorMessage: string | null; endedAt: Date | string | null },
  opts: { force?: boolean } = {},
): ContinueVerdict {
  if (isAbandonedCycle(cycle)) return canContinue(cycle, opts);
  if (!cycle.failedNode) {
    return {
      ok: false,
      reason: cycle.endedAt
        ? `Cycle ${cycle.id} completed normally — there is nothing to resume.`
        : `Cycle ${cycle.id} has no recorded failed step — there is nothing to resume.`,
    };
  }
  return canContinue(cycle, opts);
}
