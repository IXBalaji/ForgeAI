import fs from "node:fs";
import path from "node:path";
import type { DiagnosticsReport } from "./types.js";

export interface AlertState {
  signature: string;
  sentAt: string;
}

export function diagnosticsDir(): string {
  const dir = process.env.DIAGNOSTICS_DIR;
  // A relative override is relative to the cwd (the repo root for the CLI).
  return dir ? path.resolve(process.cwd(), dir) : path.join(process.cwd(), "logger", "diagnostics");
}

const REPORT_FILE = "latest.json";
const ALERT_FILE = "alert-state.json";
const LOCK_FILE = "run.lock";

function readJson(file: string): unknown {
  try {
    const text = fs.readFileSync(path.join(diagnosticsDir(), file), "utf8");
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function writeJsonAtomic(file: string, data: unknown): void {
  const dir = diagnosticsDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, file);
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* own temp file may not exist */
    }
    throw err;
  }
}

export function readReport(): DiagnosticsReport | null {
  const data = readJson(REPORT_FILE) as Partial<DiagnosticsReport> | null;
  if (!data || typeof data !== "object" || !Array.isArray(data.results)) return null;
  return data as DiagnosticsReport;
}

export function writeReport(r: DiagnosticsReport): void {
  writeJsonAtomic(REPORT_FILE, r);
}

export function readAlertState(): AlertState | null {
  const data = readJson(ALERT_FILE) as Partial<AlertState> | null;
  if (!data || typeof data !== "object") return null;
  if (typeof data.signature !== "string" || typeof data.sentAt !== "string") return null;
  return { signature: data.signature, sentAt: data.sentAt };
}

export function writeAlertState(s: AlertState | null): void {
  if (s === null) {
    try {
      fs.unlinkSync(path.join(diagnosticsDir(), ALERT_FILE));
    } catch {
      /* already absent */
    }
    return;
  }
  writeJsonAtomic(ALERT_FILE, s);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Acquire = "acquired" | "held" | "error";

/** "error" = anything other than "already exists" (EACCES, ENOENT, ...): the lock is unusable. */
function tryAcquire(lockPath: string): Acquire {
  try {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeSync(fd, `${process.pid} ${Date.now()}`);
    } finally {
      fs.closeSync(fd);
    }
    return "acquired";
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EEXIST" ? "held" : "error";
  }
}

function readLockOwner(lockPath: string): string | null {
  try {
    return fs.readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
}

function isStale(lockPath: string, staleMs: number): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false; // vanished: not stale, next attempt will just acquire
  }
}

/** Unlink the lock only if it still holds our pid (it may have been taken over). */
function removeOwnLock(lockPath: string): void {
  try {
    const owner = readLockOwner(lockPath);
    if (owner !== null && owner.split(" ")[0] !== String(process.pid)) return;
    fs.unlinkSync(lockPath);
  } catch {
    /* already gone */
  }
}

/** Remove a lock observed as stale, unless it changed hands since we looked. */
function removeStaleLock(lockPath: string, seen: string | null, staleMs: number): void {
  try {
    if (readLockOwner(lockPath) !== seen || !isStale(lockPath, staleMs)) return;
    fs.unlinkSync(lockPath);
  } catch {
    /* already gone */
  }
}

/**
 * Run `fn` under a cross-process lock. Returns `{ran:false}` when another
 * process held the lock and released it while we waited (caller may reuse its
 * cache) or the wait timed out. A lock that goes stale while we wait is taken
 * over. If the lock cannot be used at all (directory not creatable, EACCES on
 * the lock file), `fn` runs WITHOUT the lock: diagnostics infrastructure
 * problems must not stop the gate from checking credentials.
 */
export async function withRunLock<T>(
  fn: () => Promise<T>,
  opts: { staleMs?: number; waitMs?: number; pollMs?: number } = {},
): Promise<{ ran: true; value: T } | { ran: false }> {
  const staleMs = opts.staleMs ?? 60_000;
  const waitMs = opts.waitMs ?? 60_000;
  const pollMs = opts.pollMs ?? 250;
  const lockPath = path.join(diagnosticsDir(), LOCK_FILE);
  try {
    fs.mkdirSync(diagnosticsDir(), { recursive: true });
  } catch {
    return { ran: true, value: await fn() };
  }

  const deadline = Date.now() + waitMs;
  let state = tryAcquire(lockPath);
  while (state === "held") {
    const seen = readLockOwner(lockPath);
    if (isStale(lockPath, staleMs)) {
      removeStaleLock(lockPath, seen, staleMs);
      state = tryAcquire(lockPath);
      continue;
    }
    // Released while we waited, or the wait ran out: let the caller decide.
    if (seen === null || Date.now() >= deadline) return { ran: false };
    await sleep(pollMs);
    if (!fs.existsSync(lockPath)) return { ran: false };
  }
  if (state === "error") return { ran: true, value: await fn() };

  try {
    return { ran: true, value: await fn() };
  } finally {
    removeOwnLock(lockPath);
  }
}
