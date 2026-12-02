import { logger } from "./logger.js";
import { classifyError, type ClassifiedError } from "./errors/classify.js";

export interface RetryOptions {
  retries: number;
  delayMs: number;
  backoff?: "fixed" | "exponential";
  isRetryable?: (err: unknown) => boolean;
  label: string;
  /** Upper bound for any single wait (including retry-after). Default 60000. */
  maxDelayMs?: number;
  /** Full jitter (random * cap) for exponential backoff. Default true. */
  jitter?: boolean;
  onRetry?: (info: { attempt: number; waitMs: number; classified: ClassifiedError }) => void;
}

/**
 * Shared retry-with-backoff helper. Consolidates the bespoke retry loops that
 * used to be duplicated across graph.ts (pushBranchNode, autofixNode's copy of
 * the same push loop, removeWorktreeWithRetry) — now backs those plus Jira,
 * GitHub PR-lifecycle, and email calls.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  const { retries, delayMs, backoff = "fixed", isRetryable = (e: unknown) => classifyError(e).retryable, label } = opts;
  const maxDelayMs = opts.maxDelayMs ?? 60_000;
  const jitter = opts.jitter ?? true;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const canRetry = attempt < retries && isRetryable(err);
      const msg = err instanceof Error ? err.message.slice(0, 200) : String(err);
      if (!canRetry) {
        logger.error("retry", `${label} failed after ${attempt}/${retries} attempt(s).`, msg);
        throw err;
      }
      const classified = classifyError(err);
      let wait: number;
      if (classified.retryAfterMs !== undefined) {
        wait = Math.min(classified.retryAfterMs, maxDelayMs);
      } else if (backoff === "exponential") {
        const cap = Math.min(maxDelayMs, delayMs * 2 ** (attempt - 1));
        wait = jitter ? Math.floor(Math.random() * cap) : cap;
      } else {
        wait = delayMs;
      }
      opts.onRetry?.({ attempt, waitMs: wait, classified });
      logger.warn("retry", `${label} attempt ${attempt}/${retries} failed, retrying in ${wait / 1000}s...`, msg);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}
