/**
 * Web-side diagnostics helpers. web/ is a separate package and must not import
 * from src/, so the types below mirror src/diagnostics/types.ts by copy.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";

// --- Mirrors src/diagnostics/types.ts -------------------------------------
export type CheckId = "jira" | "github" | "anthropic" | "smtp" | "langsmith" | "slack";
export type Severity = "critical" | "optional";
export type CheckStatus = "ok" | "failed" | "not_configured";
export type FailureKind = "auth" | "unreachable" | "missing";

export interface CheckResult {
  id: CheckId;
  label: string;
  severity: Severity;
  status: CheckStatus;
  failureKind?: FailureKind;
  message: string;
  durationMs: number;
  ranAt: string;
}

export interface DiagnosticsReport {
  results: CheckResult[];
  blocked: boolean;
  warnings: CheckId[];
  ranAt: string;
}
// ---------------------------------------------------------------------------

const STALE_MS = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 120_000;

function repoRoot(): string {
  return process.env.ORCHESTRATOR_REPO_ROOT || resolve(process.cwd(), "..");
}

function diagnosticsDir(): string {
  return process.env.DIAGNOSTICS_DIR || join(repoRoot(), "logger", "diagnostics");
}

export function readCachedReport(): DiagnosticsReport | null {
  try {
    const text = fs.readFileSync(join(diagnosticsDir(), "latest.json"), "utf8");
    if (!text.trim()) return null;
    const data = JSON.parse(text) as Partial<DiagnosticsReport> | null;
    if (!data || typeof data !== "object" || !Array.isArray(data.results)) return null;
    return data as DiagnosticsReport;
  } catch {
    return null;
  }
}

export function getBlockingFailures(report: DiagnosticsReport | null): CheckResult[] {
  if (!report) return [];
  return report.results.filter((r) => r.severity === "critical" && r.status === "failed");
}

export function getWarnings(report: DiagnosticsReport | null): CheckResult[] {
  if (!report) return [];
  return report.results.filter(
    (r) => r.severity === "optional" && (r.status === "failed" || r.status === "not_configured"),
  );
}

export function isStale(report: DiagnosticsReport | null, now: number = Date.now()): boolean {
  if (!report) return false;
  const t = Date.parse(report.ranAt);
  if (Number.isNaN(t)) return false;
  return now - t > STALE_MS;
}

export function runDiagnosticsCli(
  args: string[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ exitCode: number } | { error: string }> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (v: { exitCode: number } | { error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(v);
    };
    let child: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        /* already exited */
      }
      done({ error: "Diagnostics timed out" });
    }, timeoutMs);

    try {
      const root = repoRoot();
      child = spawn(
        process.execPath,
        [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "src", "diagnostics", "cli.ts"), ...args],
        { cwd: root, stdio: "ignore", windowsHide: true, env: { ...process.env } },
      );
      child.on("error", () => done({ error: "Failed to start diagnostics process" }));
      child.on("close", (code) => done({ exitCode: code ?? 1 }));
    } catch {
      done({ error: "Failed to start diagnostics process" });
    }
  });
}

export async function evaluateStartGate(
  run: typeof runDiagnosticsCli = runDiagnosticsCli,
): Promise<{ allowed: true } | { allowed: false; failures: CheckResult[] }> {
  const outcome = await run(["--critical-only"]);
  if ("error" in outcome || outcome.exitCode !== 0) {
    const why = "error" in outcome ? outcome.error : `exit code ${outcome.exitCode}`;
    console.warn(`[diagnostics] start gate failing open: diagnostics did not run (${why})`);
    return { allowed: true };
  }
  const report = readCachedReport();
  if (!report) {
    console.warn("[diagnostics] start gate failing open: no readable diagnostics report");
    return { allowed: true };
  }
  const failures = getBlockingFailures(report);
  return failures.length > 0 ? { allowed: false, failures } : { allowed: true };
}

export function isSameOrigin(origin: string | null, host: string | null): boolean {
  if (origin === null) return true;
  try {
    return host !== null && new URL(origin).host === host;
  } catch {
    return false;
  }
}

type RunOutcome = { exitCode: number } | { error: string };

/**
 * Single-flight + throttle wrapper. Concurrent calls share one run; a call
 * within minIntervalMs of the last successful finish resolves `{ skipped: true }`
 * (caller should serve the cache). Failures never throttle or stick.
 */
export function createRunGuard(opts: {
  run: () => Promise<RunOutcome>;
  now?: () => number;
  minIntervalMs?: number;
}): () => Promise<RunOutcome | { skipped: true }> {
  const now = opts.now ?? Date.now;
  const minInterval = opts.minIntervalMs ?? 5000;
  let inFlight: Promise<RunOutcome> | null = null;
  let lastFinishedAt: number | null = null;
  return async () => {
    if (inFlight) return inFlight;
    if (lastFinishedAt !== null && now() - lastFinishedAt < minInterval) return { skipped: true };
    inFlight = (async (): Promise<RunOutcome> => {
      try {
        const out = await opts.run();
        if ("exitCode" in out && out.exitCode === 0) lastFinishedAt = now();
        return out;
      } catch {
        return { error: "Diagnostics run failed" };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}
