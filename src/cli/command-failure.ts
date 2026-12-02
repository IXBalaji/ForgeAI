import { logger } from "../lib/logger.js";
import { RunLockError } from "../lib/run-lock.js";
import { formatCycleFailedSentinel } from "../orchestrator/failure-category.js";
import { INCOMPLETE_CYCLE_BLOCKED_ERROR_NAME } from "../orchestrator/cycle-state.js";

/**
 * Logs a failed CLI command and returns the process exit code. A run blocked
 * by the single-run lock prints just the busy message (plus a `busy` sentinel
 * for the dashboard's log parser) — no stack, nothing recorded on a cycle row.
 */
export function handleCommandFailure(err: unknown): number {
  if (err instanceof RunLockError) {
    logger.error("cli", err.message);
    console.log(formatCycleFailedSentinel("busy", err.message));
    return 1;
  }
  // Matched by name (constant from the DB-free cycle-state module): importing
  // incomplete-cycle.ts here would pull in the DB client.
  if (err instanceof Error && err.name === INCOMPLETE_CYCLE_BLOCKED_ERROR_NAME) {
    logger.error("cli", err.message);
    return 1;
  }
  logger.error("cli", "Command failed", err);
  return 1;
}
