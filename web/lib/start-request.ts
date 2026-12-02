/**
 * Request/response helpers for POST /api/workflow/start (used by
 * start-workflow-button.tsx).
 */
import type { RunMode } from "./types";

/**
 * normal: default start (continues an incomplete cycle when one exists);
 * force: "Resume anyway" — continue despite a permanent failure;
 * fresh: "Start fresh" — abandon the incomplete cycle (Epic closed as
 * abandoned, tickets untouched) and start a new one.
 */
export type StartAction = "normal" | "force" | "fresh";

export function buildStartRequestBody(
  mode: RunMode,
  action: StartAction,
): { mode: RunMode; force?: true; startFresh?: true } {
  if (action === "force") return { mode, force: true };
  if (action === "fresh") return { mode, startFresh: true };
  return { mode };
}

export interface BlockedCycle {
  cycleId: string;
  reason: string;
}

/** Message for a 409 from the start route; `blocked` is set when force / start fresh can help. */
export function describeStartConflict(data: { error?: string; cycleId?: string; reason?: string }): {
  message: string;
  blocked: BlockedCycle | null;
} {
  if (data.error === "incomplete_cycle_blocked" && data.cycleId) {
    const reason = data.reason ?? "";
    return {
      message: `Cannot continue the incomplete cycle ${data.cycleId}: ${reason}`,
      blocked: { cycleId: data.cycleId, reason },
    };
  }
  return { message: "A workflow is already running.", blocked: null };
}
