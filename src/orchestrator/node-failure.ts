import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { iterationCycles } from "../db/schema.js";
import { classifyError } from "../lib/errors/classify.js";
import { withRetry } from "../lib/retry.js";
import { logger } from "../lib/logger.js";
import { redactSecrets } from "../observability/sanitize.js";

const NODE_ATTEMPTS = 3;
const RETRYABLE_KINDS = new Set(["transient", "rate_limited", "bad_output"]);

export interface NodeFailureOptions {
  /**
   * Re-run the node on transient / rate-limited / bad-output errors. Turn off
   * for nodes that are not safe to re-run (they commit, merge, open PRs or
   * already retry internally) — their failure is still recorded.
   */
  retry?: boolean;
}

/**
 * Wraps a graph node: retries retryable errors (3 attempts, exponential
 * backoff), and on final failure records the failed step on the cycle row
 * (best-effort) before rethrowing, so the cycle can be resumed from it.
 */
export function withNodeFailureRecording<S>(
  nodeName: string,
  cycleIdOf: (s: S) => string,
  fn: (s: S) => Promise<Partial<S>>,
  opts: NodeFailureOptions = {},
): (s: S) => Promise<Partial<S>> {
  const retry = opts.retry ?? true;
  return async (state: S) => {
    let attempts = 0;
    try {
      return await withRetry(
        () => {
          attempts++;
          return fn(state);
        },
        {
          retries: retry ? NODE_ATTEMPTS : 1,
          delayMs: parseInt(process.env.NODE_RETRY_DELAY_MS ?? "2000", 10),
          backoff: "exponential",
          label: `step ${nodeName}`,
          isRetryable: (err) => RETRYABLE_KINDS.has(classifyError(err).kind),
        },
      );
    } catch (err) {
      await recordCycleFailure(cycleIdOf(state), nodeName, err, attempts);
      throw err;
    }
  };
}

/**
 * Records the failed step on the cycle row (best-effort: a DB error is only
 * logged). Shared by the node wrapper and the run-level failure path.
 */
export async function recordCycleFailure(cycleId: string, nodeName: string, err: unknown, attempts = 1): Promise<void> {
  const classified = classifyError(err);
  const errorMessage = redactSecrets(classified.message).slice(0, 500);
  logger.error(
    "orchestrate",
    `Step ${nodeName} failed (${classified.kind}${classified.requestId ? `, request ${classified.requestId}` : ""}) after ${attempts} attempt(s): ${errorMessage.slice(0, 200)}`,
  );
  try {
    await db
      .update(iterationCycles)
      .set({
        failedNode: nodeName,
        errorCategory: classified.kind,
        errorMessage,
        errorRequestId: classified.requestId ?? null,
        failedAt: new Date(),
      })
      .where(eq(iterationCycles.id, cycleId));
  } catch (dbErr) {
    logger.warn("orchestrate", `Could not record failed step ${nodeName} for cycle ${cycleId}: ${(dbErr as Error)?.message ?? dbErr}`);
  }
}
