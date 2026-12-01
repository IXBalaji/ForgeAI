import { runDiagnostics } from "./run.js";
import type { CheckResult } from "./types.js";

/** Commands that never touch Jira / GitHub / Anthropic, so they are not gated. */
export const UNGATED_COMMANDS = new Set<string>(["scan:rules", "cost-report"]);

export type GateResult =
  | { allowed: true }
  | { allowed: false; reason: string; failures: CheckResult[] };

/**
 * Pre-flight gate for CLI commands: runs the critical diagnostics (which also
 * alerts) and blocks when any critical service failed. The reason is a single
 * line built only from service labels and failure kinds, never secrets.
 */
export async function criticalGate(commandName: string): Promise<GateResult> {
  if (UNGATED_COMMANDS.has(commandName)) return { allowed: true };
  const report = await runDiagnostics({ scope: "critical" });
  if (!report.blocked) return { allowed: true };
  const failures = report.results.filter((r) => r.severity === "critical" && r.status === "failed");
  const reason =
    "Critical service check failed: " +
    failures.map((f) => `${f.label} (${f.failureKind ?? "failed"})`).join(", ");
  return { allowed: false, reason, failures };
}
