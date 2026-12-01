import fs from "node:fs";
import path from "node:path";
import type { DiagnosticsReport } from "./types.js";

export interface AlertState {
  signature: string;
  sentAt: string;
}

export function diagnosticsDir(): string {
  return process.env.DIAGNOSTICS_DIR || path.join(process.cwd(), "logger", "diagnostics");
}

const REPORT_FILE = "last-run.json";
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

function tryAcquire(lockPath: string): boolean {
  try {
    const fd = fs.openSync(lockPath, "wx");
    try {
      fs.writeSync(fd, `${process.pid} ${Date.now()}`);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

function isStale(lockPath: string, staleMs: number): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false; // vanished: not stale, next attempt will just acquire
  }
}

function removeLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    /* already gone */
  }
}

export async function withRunLock<T>(
  fn: () => Promise<T>,
  opts: { staleMs?: number; waitMs?: number; pollMs?: number } = {},
): Promise<{ ran: true; value: T } | { ran: false }> {
  const staleMs = opts.staleMs ?? 60_000;
  const waitMs = opts.waitMs ?? 60_000;
  const pollMs = opts.pollMs ?? 250;
  fs.mkdirSync(diagnosticsDir(), { recursive: true });
  const lockPath = path.join(diagnosticsDir(), LOCK_FILE);

  let acquired = tryAcquire(lockPath);
  if (!acquired && isStale(lockPath, staleMs)) {
    removeLock(lockPath);
    acquired = tryAcquire(lockPath);
  }

  if (!acquired) {
    // Someone else is running: wait for release, then let the caller reuse the cache.
    const deadline = Date.now() + waitMs;
    while (fs.existsSync(lockPath) && Date.now() < deadline) {
      if (isStale(lockPath, staleMs)) break;
      await sleep(pollMs);
    }
    return { ran: false };
  }

  try {
    return { ran: true, value: await fn() };
  } finally {
    removeLock(lockPath);
  }
}
