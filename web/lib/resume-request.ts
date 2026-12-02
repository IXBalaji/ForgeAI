/**
 * Request helpers for POST /api/workflow/:cycleId/resume (used by the Resume
 * button in run-results.tsx and by the route).
 */
import type { CycleState } from "./cycle-state";
import type { RunFailure } from "./types";

/** Parsed request body: only `force` is read; unknown fields and wrong types are ignored. */
export function parseResumeBody(raw: unknown): { force: boolean } {
  const force = typeof raw === "object" && raw !== null && (raw as { force?: unknown }).force === true;
  return { force };
}

export function buildResumeRequestBody(force: boolean): { force?: true } {
  return force ? { force: true } : {};
}

/**
 * Which resume action the UI offers: "force" for a permanent failure ("Resume
 * anyway (force)", after the cause is fixed), "plain" for any other failure,
 * null when there is nothing to resume (no failure, running, completed or
 * abandoned cycle).
 */
export function resumeActionFor(
  failure: RunFailure | null,
  cycleState: CycleState,
  processAlive: boolean,
): "plain" | "force" | null {
  if (!failure || cycleState !== "failed" || processAlive) return null;
  return failure.category === "permanent" ? "force" : "plain";
}
