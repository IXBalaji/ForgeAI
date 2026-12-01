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

export const CRITICAL_IDS: CheckId[] = ["jira", "github", "anthropic"];
export const OPTIONAL_IDS: CheckId[] = ["smtp", "langsmith", "slack"];
