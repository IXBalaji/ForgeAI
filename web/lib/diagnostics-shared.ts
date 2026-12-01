/**
 * Browser-safe diagnostics types and pure helpers. NO node imports here:
 * client components import this module, never ./diagnostics (server-only code).
 * The types mirror src/diagnostics/types.ts by copy (web/ must not import src/).
 */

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

/** "Jira: Jira rejected the credentials (auth)". Only label, message and kind are used. */
export function formatFailureLine(f: { label: string; message: string; failureKind?: string }): string {
  const base = `${f.label}: ${f.message}`;
  return f.failureKind ? `${base} (${f.failureKind})` : base;
}

/** "SMTP: login failed (auth)" or "LangSmith: not configured". */
export function formatResultLine(r: CheckResult): string {
  if (r.status === "not_configured") return `${r.label}: not configured`;
  return formatFailureLine(r);
}

/** "5 minutes ago" style text for a report's run time. */
export function formatCheckedAgo(report: DiagnosticsReport, now: number = Date.now()): string {
  const t = Date.parse(report.ranAt);
  if (Number.isNaN(t)) return "at an unknown time";
  const minutes = Math.floor(Math.max(0, now - t) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}
