/**
 * Single-run guarantee: a Postgres session-level advisory lock held on a
 * dedicated connection for the whole orchestrator run. Postgres drops it
 * automatically when the holding connection ends (including when the
 * process dies), so "lock held" is also an accurate liveness signal.
 */
import pg from "pg";
import { logger } from "./logger.js";

/**
 * Fixed advisory-lock key (passed to Postgres as a bigint).
 * KEEP IN SYNC with the copy in web/lib/run-registry.ts — src/lib/run-lock.test.ts
 * asserts the two values are equal.
 */
export const RUN_LOCK_KEY = 7311001;

export const RUN_LOCK_BUSY_MESSAGE = "Another cycle is running — only one cycle can run at a time.";

/** The busy message, naming the running cycle when it is known. */
export function runLockBusyMessage(runningCycleId?: string | null): string {
  return runningCycleId
    ? `Another cycle (${runningCycleId}) is running — only one cycle can run at a time.`
    : RUN_LOCK_BUSY_MESSAGE;
}

/** Thrown when another cycle holds the run lock. Never recorded as a cycle failure. */
export class RunLockError extends Error {
  constructor(message: string = RUN_LOCK_BUSY_MESSAGE) {
    super(message);
    this.name = "RunLockError";
  }
}

/**
 * How Postgres shows a single-bigint advisory lock in pg_locks: classid = high
 * 32 bits, objid = low 32 bits (both unsigned, as oids), objsubid = 1.
 */
export function advisoryLockIds(key: number | bigint): { classid: number; objid: number } {
  const k = BigInt.asUintN(64, BigInt(key));
  return { classid: Number(k >> 32n), objid: Number(k & 0xffffffffn) };
}

/** Read-only probe query: never takes the lock. */
export const RUN_LOCK_PROBE_SQL =
  // pg_locks is cluster-wide; advisory locks are per database, so filter to ours.
  "select 1 from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and classid = $1 and objid = $2 and objsubid = 1 and granted";

/** Try-lock attempts in acquireRunLock (belt-and-braces against a lock held only briefly). */
export const RUN_LOCK_ATTEMPTS = 3;
export const RUN_LOCK_RETRY_DELAY_MS = 150;

export interface RunLock {
  release(): Promise<void>;
}

function newClient(): pg.Client {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set — cannot take the single-run lock.");
  }
  return new pg.Client({ connectionString });
}

async function closeQuietly(client: pg.Client): Promise<void> {
  try {
    await client.end();
  } catch {
    /* connection already gone — the lock went with it */
  }
}

/**
 * Takes the run lock on a dedicated connection kept open until `release()`.
 * Retries the try-lock (RUN_LOCK_ATTEMPTS, RUN_LOCK_RETRY_DELAY_MS apart).
 * Returns null (connection closed) when another session holds it. Connection
 * errors propagate — they are not "busy".
 */
export async function acquireRunLock(cycleId: string): Promise<RunLock | null> {
  const client = newClient();
  // An idle-connection error must not crash the process; the lock is lost with
  // the connection, so say so.
  client.on("error", (err) => {
    logger.warn("run-lock", `Run-lock connection for cycle ${cycleId} errored — the single-run lock may be lost: ${err?.message ?? err}`);
  });
  await client.connect();
  let locked = false;
  try {
    for (let attempt = 1; attempt <= RUN_LOCK_ATTEMPTS && !locked; attempt++) {
      if (attempt > 1) await new Promise((r) => setTimeout(r, RUN_LOCK_RETRY_DELAY_MS));
      const res = await client.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
      locked = res.rows[0]?.locked === true;
    }
  } finally {
    if (!locked) await closeQuietly(client);
  }
  if (!locked) return null;

  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        await client.query("select pg_advisory_unlock($1) as unlocked", [RUN_LOCK_KEY]);
      } catch (err) {
        logger.warn("run-lock", `Could not unlock the run lock for cycle ${cycleId} (closing the connection releases it): ${(err as Error)?.message ?? err}`);
      } finally {
        await closeQuietly(client);
      }
    },
  };
}

/**
 * Read-only probe via pg_locks (never takes the lock, so it cannot make a
 * concurrent acquire fail). True when some session holds the lock.
 */
export async function isRunLockHeld(): Promise<boolean> {
  const client = newClient();
  client.on("error", () => {});
  await client.connect();
  try {
    const { classid, objid } = advisoryLockIds(RUN_LOCK_KEY);
    const res = await client.query(RUN_LOCK_PROBE_SQL, [classid, objid]);
    return res.rows.length > 0;
  } finally {
    await closeQuietly(client);
  }
}
