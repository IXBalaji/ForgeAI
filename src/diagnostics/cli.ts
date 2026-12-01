import "./load-env.js";
import { runDiagnostics } from "./run.js";
import { sendTestAlert } from "./alert.js";

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--test-alert")) {
    const result = await sendTestAlert();
    console.log(result.email ? "Test alert email sent." : "Test alert email was NOT sent.");
    console.log(
      result.slack === null
        ? "Slack is not configured."
        : result.slack
          ? "Test alert posted to Slack."
          : "Test alert was NOT posted to Slack.",
    );
    // Machine-readable line consumed by the web test-alert route.
    console.log(`TEST_ALERT_RESULT ${JSON.stringify(result)}`);
    return result.email || result.slack === true ? 0 : 2;
  }
  const report = await runDiagnostics({
    scope: args.includes("--critical-only") ? "critical" : "all",
    alert: !args.includes("--no-alert"),
  });
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(`${pad("SERVICE", 12)}${pad("SEVERITY", 10)}${pad("STATUS", 16)}MESSAGE`);
  for (const r of report.results) {
    console.log(`${pad(r.label, 12)}${pad(r.severity, 10)}${pad(r.status, 16)}${r.message}`);
  }
  console.log(report.blocked ? "\nBLOCKED: a critical service check failed." : "\nOK: no critical failures.");
  if (report.warnings.length) console.log(`Warnings: ${report.warnings.join(", ")}`);
  return 0;
}

main().then(
  // Explicit exit so a lingering socket (e.g. SMTP) cannot keep the process alive;
  // the empty write's callback guarantees buffered stdout is flushed first.
  (code) => process.stdout.write("", () => process.exit(code)),
  (err) => {
    console.error("Diagnostics crashed:", err instanceof Error ? err.message : "unknown error");
    process.exit(1);
  },
);
