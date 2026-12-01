import { checkAnthropic, checkGithub, checkJira } from "./checks-critical.js";
import { checkLangsmith, checkSlack, checkSmtp } from "./checks-optional.js";
import { maybeSendAlert } from "./alert.js";
import { readReport, withRunLock, writeReport } from "./store.js";
import { CRITICAL_IDS, OPTIONAL_IDS } from "./types.js";
import type { CheckId, CheckResult, DiagnosticsReport, Severity } from "./types.js";

interface CheckDef {
  id: CheckId;
  label: string;
  severity: Severity;
  run: () => Promise<CheckResult>;
}

const ALL_CHECKS: CheckDef[] = [
  { id: "jira", label: "Jira", severity: "critical", run: () => checkJira() },
  { id: "github", label: "GitHub", severity: "critical", run: () => checkGithub() },
  { id: "anthropic", label: "Anthropic", severity: "critical", run: () => checkAnthropic() },
  { id: "smtp", label: "SMTP", severity: "optional", run: () => checkSmtp() },
  { id: "langsmith", label: "LangSmith", severity: "optional", run: () => checkLangsmith() },
  { id: "slack", label: "Slack", severity: "optional", run: () => checkSlack() },
];

async function runOne(def: CheckDef): Promise<CheckResult> {
  const started = Date.now();
  try {
    return await def.run();
  } catch {
    return {
      id: def.id,
      label: def.label,
      severity: def.severity,
      status: "failed",
      failureKind: "unreachable",
      message: "Check crashed unexpectedly",
      durationMs: Date.now() - started,
      ranAt: new Date().toISOString(),
    };
  }
}

async function execute(scope: "all" | "critical"): Promise<DiagnosticsReport> {
  const selected = scope === "critical" ? ALL_CHECKS.filter((c) => c.severity === "critical") : ALL_CHECKS;
  const fresh = await Promise.all(selected.map(runOne));
  const previous = readReport();
  const byId = new Map<CheckId, CheckResult>();
  for (const r of previous?.results ?? []) byId.set(r.id, r);
  for (const r of fresh) byId.set(r.id, r);
  const order = [...CRITICAL_IDS, ...OPTIONAL_IDS];
  const results = order.map((id) => byId.get(id)).filter((r): r is CheckResult => !!r);
  const report: DiagnosticsReport = {
    results,
    blocked: results.some((r) => r.severity === "critical" && r.status === "failed"),
    warnings: results
      .filter((r) => r.severity === "optional" && (r.status === "failed" || r.status === "not_configured"))
      .map((r) => r.id),
    ranAt: new Date().toISOString(),
  };
  writeReport(report);
  return report;
}

export async function runDiagnostics(
  opts: { scope?: "all" | "critical"; alert?: boolean } = {},
): Promise<DiagnosticsReport> {
  const scope = opts.scope ?? "all";
  const alert = opts.alert ?? true;
  const locked = await withRunLock(async () => {
    const report = await execute(scope);
    if (alert) await maybeSendAlert(report);
    return report;
  });
  if (locked.ran) return locked.value;
  // Another run held the lock: reuse its fresh cache; if none exists, run ourselves.
  const cached = readReport();
  if (cached) return cached;
  const report = await execute(scope);
  if (alert) await maybeSendAlert(report);
  return report;
}
