/**
 * Web-side diagnostics helpers. web/ is a separate package and must not import
 * from src/, so the types below mirror src/diagnostics/types.ts by copy.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { CheckResult, DiagnosticsReport } from "./diagnostics-shared";
import { getBlockingFailures } from "./diagnostics-shared";

export * from "./diagnostics-shared";

const DEFAULT_TIMEOUT_MS = 120_000;

function repoRoot(): string {
  return process.env.ORCHESTRATOR_REPO_ROOT || resolve(process.cwd(), "..");
}

function diagnosticsDir(): string {
  const dir = process.env.DIAGNOSTICS_DIR;
  if (!dir) return join(repoRoot(), "logger", "diagnostics");
  // A relative override is relative to the repo root (the CLI's cwd), not web/.
  return isAbsolute(dir) ? dir : resolve(repoRoot(), dir);
}

export function readCachedReport(): DiagnosticsReport | null {
  try {
    const text = fs.readFileSync(join(diagnosticsDir(), "latest.json"), "utf8");
    if (!text.trim()) return null;
    const data = JSON.parse(text) as Partial<DiagnosticsReport> | null;
    if (!data || typeof data !== "object" || !Array.isArray(data.results)) return null;
    // Keep only well-formed entries so a bad one can never throw in consumers.
    const results = data.results.filter(
      (r): r is CheckResult =>
        !!r &&
        typeof r === "object" &&
        typeof (r as CheckResult).id === "string" &&
        typeof (r as CheckResult).severity === "string" &&
        typeof (r as CheckResult).status === "string",
    );
    return { ...(data as DiagnosticsReport), results };
  } catch {
    return null;
  }
}

export type CliOutcome = { exitCode: number; stdout?: string } | { error: string };

export function runDiagnosticsCli(
  args: string[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  opts: { captureStdout?: boolean } = {},
): Promise<CliOutcome> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = "";
    const done = (v: CliOutcome) => {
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
        {
          cwd: root,
          stdio: opts.captureStdout ? ["ignore", "pipe", "ignore"] : "ignore",
          windowsHide: true,
          env: { ...process.env },
        },
      );
      if (opts.captureStdout) {
        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdout.length < 65_536) stdout += chunk.toString("utf8");
        });
      }
      child.on("error", () => done({ error: "Failed to start diagnostics process" }));
      child.on("close", (code) =>
        done(opts.captureStdout ? { exitCode: code ?? 1, stdout } : { exitCode: code ?? 1 }),
      );
    } catch {
      done({ error: "Failed to start diagnostics process" });
    }
  });
}

export async function evaluateStartGate(
  run: typeof runDiagnosticsCli = runDiagnosticsCli,
): Promise<{ allowed: true } | { allowed: false; failures: CheckResult[] }> {
  const startedAt = Date.now();
  const outcome = await run(["--critical-only"]);
  if ("error" in outcome || outcome.exitCode !== 0) {
    const why = "error" in outcome ? outcome.error : `exit code ${outcome.exitCode}`;
    // The CLI may have finished its gate (and written a fresh report) before it
    // timed out or failed later, e.g. while delivering an alert. A report newer
    // than this gate's start is authoritative; an older one is not.
    const fresh = readCachedReport();
    if (fresh && Date.parse(fresh.ranAt) >= startedAt) {
      const failures = getBlockingFailures(fresh);
      return failures.length > 0 ? { allowed: false, failures } : { allowed: true };
    }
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
        // Promise.resolve().then so a synchronous throw is caught like a rejection.
        const out = await Promise.resolve().then(opts.run);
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
