/**
 * Registry of the active orchestrator run.
 *
 * Liveness comes from the orchestrator's Postgres advisory lock (see
 * src/lib/run-lock.ts): Postgres drops it when the holding process dies, so a
 * held lock means a run is alive — whether it was started here or from the
 * CLI. The `.run/active.lock` file only guards the short window between
 * spawning a child and the child taking the lock, and carries the
 * cycleId/startedAt shown to the UI.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isNull, sql } from "drizzle-orm";
import { db, getPgPool } from "./db";
import { iterationCycles } from "./schema";

const RUN_DIR = join(process.cwd(), ".run");
const LOCK_FILE = join(RUN_DIR, "active.lock");

/**
 * Advisory-lock key of the single-run guard (a Postgres bigint).
 * KEEP IN SYNC with RUN_LOCK_KEY in src/lib/run-lock.ts (the orchestrator's
 * copy) — src/lib/run-lock.test.ts asserts the two values are equal.
 */
export const RUN_LOCK_KEY = 7311001;

/** cycleId reported when the lock is held but no cycle can be identified. */
export const UNKNOWN_CYCLE_ID = "unknown";

export interface ActiveRunRecord {
  cycleId: string;
  pid: number;
  startedAt: string;
}

/**
 * Ensure the .run directory exists.
 */
async function ensureRunDir(): Promise<void> {
  await fs.mkdir(RUN_DIR, { recursive: true });
}

/**
 * Check if a process is alive by PID.
 *
 * On Windows, process.kill(pid, 0) throws if the process doesn't exist.
 * On POSIX, it returns without error if the process exists.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ESRCH") {
      return false; // process not found
    }
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true; // process exists but we lack permission to signal it
    }
    return false;
  }
}

/**
 * How Postgres shows a single-bigint advisory lock in pg_locks: classid = high
 * 32 bits, objid = low 32 bits (unsigned), objsubid = 1. Copy of
 * advisoryLockIds in src/lib/run-lock.ts.
 */
export function advisoryLockIds(key: number | bigint): { classid: number; objid: number } {
  const k = BigInt.asUintN(64, BigInt(key));
  return { classid: Number(k >> BigInt(32)), objid: Number(k & BigInt(0xffffffff)) };
}

/**
 * Probe the orchestrator's single-run lock READ-ONLY via pg_locks — it never
 * takes the lock, so polling cannot make a starting run fail. True when some
 * session holds it. Copy of isRunLockHeld in src/lib/run-lock.ts (web has its
 * own pool).
 */
export async function isRunLockHeld(): Promise<boolean> {
  const pool = getPgPool();
  if (!pool) throw new Error("DATABASE_URL is required in the root .env file");
  const { classid, objid } = advisoryLockIds(RUN_LOCK_KEY);
  const res = await pool.query(
    // pg_locks is cluster-wide; advisory locks are per database, so filter to ours.
    "select 1 from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and classid = $1 and objid = $2 and objsubid = 1 and granted",
    [classid, objid],
  );
  return res.rows.length > 0;
}

/** isRunLockHeld, or null when it cannot be determined (no DB / DB error). */
async function probeRunLock(): Promise<boolean | null> {
  try {
    return await isRunLockHeld();
  } catch (err) {
    console.warn("[run-registry] Could not probe the run lock; falling back to the lock file/PID:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Best-effort identity of a run that holds the lock without a lock file
 * (e.g. started from the CLI): the open cycle that most recently took the
 * lock (then the newest open cycle); a placeholder when none is found.
 */
async function lockHolderRecord(): Promise<ActiveRunRecord> {
  try {
    if (db) {
      const [row] = await db
        .select({ id: iterationCycles.id, startedAt: iterationCycles.startedAt })
        .from(iterationCycles)
        .where(isNull(iterationCycles.endedAt))
        .orderBy(sql`${iterationCycles.lockAcquiredAt} desc nulls last`, sql`${iterationCycles.startedAt} desc`)
        .limit(1);
      if (row) return { cycleId: row.id, pid: 0, startedAt: new Date(row.startedAt).toISOString() };
    }
  } catch (err) {
    console.warn("[run-registry] Could not look up the running cycle:", err instanceof Error ? err.message : err);
  }
  return { cycleId: UNKNOWN_CYCLE_ID, pid: 0, startedAt: new Date().toISOString() };
}

async function readLockFile(): Promise<ActiveRunRecord | null> {
  try {
    const contents = await fs.readFile(LOCK_FILE, "utf-8");
    return JSON.parse(contents) as ActiveRunRecord;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Register a new active run — write the lock file.
 */
export async function registerActiveRun(record: ActiveRunRecord): Promise<void> {
  await ensureRunDir();
  await fs.writeFile(LOCK_FILE, JSON.stringify(record, null, 2), "utf-8");
}

/**
 * Clear the active run — remove the lock file.
 */
export async function clearActiveRun(_cycleId: string): Promise<void> {
  await ensureRunDir();
  try {
    await fs.unlink(LOCK_FILE);
  } catch (err: unknown) {
    // Ignore ENOENT — lock file already gone
    if (err && typeof err === "object" && "code" in err && err.code !== "ENOENT") {
      throw err;
    }
  }
}

/**
 * Get the active run, if any.
 *
 * - `{ active: true, ...record }` when the advisory lock is held (record from
 *   the lock file, else the running cycle from the DB, else UNKNOWN_CYCLE_ID
 *   with pid 0), or when the lock is free but the lock file's PID is alive
 *   (spawn window — the child has not taken the lock yet).
 * - `{ active: "stalled", ...record }` only when a lock file exists, the lock
 *   is free and its PID is dead.
 * - `{ active: false }` otherwise.
 *
 * If the lock cannot be probed (no DB / DB error) it falls back to the lock
 * file + PID check.
 */
export async function getActiveRun(): Promise<
  | { active: false }
  | ({ active: true } & ActiveRunRecord)
  | ({ active: "stalled" } & ActiveRunRecord)
> {
  await ensureRunDir();
  const [record, lockHeld] = await Promise.all([readLockFile(), probeRunLock()]);

  if (lockHeld === true) {
    return { active: true, ...(record ?? (await lockHolderRecord())) };
  }
  if (!record) return { active: false };
  if (isProcessAlive(record.pid)) return { active: true, ...record };
  return { active: "stalled", ...record };
}

/**
 * Get the log file path for a given cycle ID.
 *
 * Validates cycleId to prevent path traversal attacks.
 */
export function getLogFilePath(cycleId: string): string {
  // Strict validation: only alphanumeric, hyphens, and underscores
  // This matches the UUID format generated by the database
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cycleId)) {
    throw new Error("Invalid cycleId format");
  }

  return join(RUN_DIR, `${cycleId}.log`);
}

/**
 * Read the tail of a log file (last N lines), sanitized.
 *
 * Returns empty array if the file doesn't exist.
 */
export async function readLogTail(cycleId: string, maxLines = 20): Promise<string[]> {
  const logPath = getLogFilePath(cycleId);

  try {
    const contents = await fs.readFile(logPath, "utf-8");
    const lines = contents.split("\n").filter((line) => line.trim().length > 0);
    return lines.slice(-maxLines);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
}
