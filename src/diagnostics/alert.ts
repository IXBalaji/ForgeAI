import { sendEmail, sendErrorAlertEmail } from "../integrations/email.js";
import { logger } from "../lib/logger.js";
import { redactSecrets } from "../observability/sanitize.js";
import type { CheckResult, DiagnosticsReport } from "./types.js";
import { readAlertState, writeAlertState } from "./store.js";

const DEDUPE_MS = 24 * 60 * 60 * 1000;
/** Upper bound for one email attempt; the transporter itself has no timeout. */
export const EMAIL_TIMEOUT_MS = 20_000;

/** Resolve with fn()'s value, or `false` if it does not settle in time. Timer is always cleared. */
async function withTimeout(fn: () => Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export type AlertOutcome = "sent" | "fallback" | "skipped" | "cleared" | "none";

function failedCritical(report: DiagnosticsReport): CheckResult[] {
  return report.results.filter((r) => r.severity === "critical" && r.status === "failed");
}

export function signatureOf(report: DiagnosticsReport): string | null {
  if (!report.blocked) return null;
  const failed = failedCritical(report);
  if (failed.length === 0) return null;
  return failed
    .map((r) => `${r.id}:${r.failureKind ?? "unknown"}`)
    .sort()
    .join("|");
}

function buildAlert(report: DiagnosticsReport): { subject: string; body: string } {
  const failed = failedCritical(report);
  const subject = `ForgeAI blocked: ${failed.map((r) => r.label).join(", ")} failing`;
  const lines = failed.map((r) => `- ${r.label} (${r.id}): ${r.failureKind ?? "unknown"} - ${r.message}`);
  const body = redactSecrets(
    [
      "ForgeAI system diagnostics found critical failures. The pipeline will not run until they are fixed.",
      "",
      ...lines,
      "",
      `Checked at: ${report.ranAt}`,
    ].join("\n"),
  );
  return { subject, body };
}

function storeState(signature: string, now: number): void {
  try {
    writeAlertState({ signature, sentAt: new Date(now).toISOString() });
  } catch (err) {
    logger.warn("diagnostics", `Could not persist alert state: ${err instanceof Error ? redactSecrets(err.message) : "unknown error"}`);
  }
}

async function postSlack(text: string): Promise<boolean> {
  try {
    const { notifySlack } = await import("../lib/notify.js");
    return (await notifySlack(text)) === true;
  } catch (err) {
    logger.error("diagnostics", `Slack alert fallback failed: ${err instanceof Error ? redactSecrets(err.message) : "unknown error"}`);
    return false;
  }
}

export async function maybeSendAlert(report: DiagnosticsReport, now: number = Date.now()): Promise<AlertOutcome> {
  try {
    const signature = signatureOf(report);
    const state = readAlertState();

    if (signature === null) {
      if (state) {
        writeAlertState(null);
        return "cleared";
      }
      return "none";
    }

    if (state && state.signature === signature) {
      const sentAt = Date.parse(state.sentAt);
      const age = now - sentAt;
      // A sentAt in the future (clock change, bad file) counts as expired.
      if (Number.isFinite(sentAt) && age >= 0 && age < DEDUPE_MS) return "skipped";
    }

    const { subject, body } = buildAlert(report);
    let emailed = false;
    try {
      emailed = await withTimeout(() => sendErrorAlertEmail(subject, body), EMAIL_TIMEOUT_MS);
    } catch (err) {
      logger.error("diagnostics", `Alert email failed: ${err instanceof Error ? redactSecrets(err.message) : "unknown error"}`);
    }

    if (emailed) {
      storeState(signature, now);
      return "sent";
    }

    const summary = redactSecrets(`[ALERT] ${subject} (email not delivered)\n${body}`);
    logger.error("diagnostics", summary);
    const slackOk = await postSlack(summary);
    if (slackOk) storeState(signature, now);
    return "fallback";
  } catch (err) {
    try {
      logger.error("diagnostics", `Alerting failed: ${err instanceof Error ? redactSecrets(err.message) : "unknown error"}`);
    } catch {
      /* never throw */
    }
    return "fallback";
  }
}

export interface TestAlertResult {
  email: boolean;
  /** null when SLACK_WEBHOOK_URL is unset. */
  slack: boolean | null;
}

export async function sendTestAlert(): Promise<TestAlertResult> {
  let email = false;
  try {
    email = await withTimeout(
      () =>
        sendEmail(
          "[TEST] ForgeAI diagnostics test alert",
          "This is a test alert from ForgeAI system diagnostics. No action is needed.",
        ),
      EMAIL_TIMEOUT_MS,
    );
  } catch (err) {
    logger.error("diagnostics", `Test alert email failed: ${err instanceof Error ? redactSecrets(err.message) : "unknown error"}`);
  }
  const slack = process.env.SLACK_WEBHOOK_URL
    ? await postSlack("[TEST] ForgeAI diagnostics test alert. No action is needed.")
    : null;
  return { email, slack };
}
