import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckResult, DiagnosticsReport } from "./types.js";

const sendErrorAlertEmail = vi.fn();
const sendEmail = vi.fn();
const notifySlack = vi.fn();
vi.mock("../integrations/email.js", () => ({
  sendErrorAlertEmail: (...a: unknown[]) => sendErrorAlertEmail(...a),
  sendEmail: (...a: unknown[]) => sendEmail(...a),
}));
vi.mock("../lib/notify.js", () => ({ notifySlack: (...a: unknown[]) => notifySlack(...a) }));

import { maybeSendAlert, sendTestAlert, signatureOf } from "./alert.js";
import { readAlertState } from "./store.js";

const HOUR = 3_600_000;

function res(p: Partial<CheckResult> & Pick<CheckResult, "id" | "label">): CheckResult {
  return {
    severity: "critical",
    status: "ok",
    message: "ok",
    durationMs: 1,
    ranAt: "2026-12-01T00:00:00.000Z",
    ...p,
  };
}
const failed = (id: CheckResult["id"], label: string, kind: "auth" | "unreachable", message = "boom") =>
  res({ id, label, status: "failed", failureKind: kind, message });

function report(results: CheckResult[]): DiagnosticsReport {
  const blocked = results.some((r) => r.severity === "critical" && r.status !== "ok");
  return { results, blocked, warnings: [], ranAt: "2026-12-01T00:00:00.000Z" };
}
const blockedReport = () =>
  report([failed("jira", "Jira", "unreachable", "Jira down"), failed("github", "GitHub", "auth", "bad token")]);
const healthy = () => report([res({ id: "jira", label: "Jira" })]);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-alert-"));
  process.env.DIAGNOSTICS_DIR = dir;
  sendErrorAlertEmail.mockReset().mockResolvedValue(true);
  sendEmail.mockReset().mockResolvedValue(true);
  notifySlack.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  delete process.env.DIAGNOSTICS_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("signatureOf", () => {
  it("is sorted and order-independent", () => {
    const a = report([failed("jira", "Jira", "unreachable"), failed("github", "GitHub", "auth")]);
    const b = report([failed("github", "GitHub", "auth"), failed("jira", "Jira", "unreachable")]);
    expect(signatureOf(a)).toBe("github:auth|jira:unreachable");
    expect(signatureOf(b)).toBe(signatureOf(a));
  });
  it("is null when healthy or only optional failures", () => {
    expect(signatureOf(healthy())).toBeNull();
    expect(
      signatureOf(report([res({ id: "slack", label: "Slack", severity: "optional", status: "failed", failureKind: "auth" })])),
    ).toBeNull();
  });
});

describe("maybeSendAlert", () => {
  it("sends once with labels and details, stores state", async () => {
    const now = Date.parse("2026-12-01T00:00:00Z");
    expect(await maybeSendAlert(blockedReport(), now)).toBe("sent");
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(1);
    const [subject, body] = sendErrorAlertEmail.mock.calls[0] as [string, string];
    expect(subject).toContain("Jira");
    expect(subject).toContain("GitHub");
    expect(body).toContain("unreachable");
    expect(body).toContain("Jira down");
    expect(body).toContain("auth");
    expect(body).toContain("bad token");
    expect(readAlertState()?.signature).toBe("github:auth|jira:unreachable");
  });

  it("dedupes within 24h, resends after, and on a different signature", async () => {
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    await maybeSendAlert(blockedReport(), t0);
    expect(await maybeSendAlert(blockedReport(), t0 + HOUR)).toBe("skipped");
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(1);
    expect(await maybeSendAlert(blockedReport(), t0 + 25 * HOUR)).toBe("sent");
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(2);
    const other = report([failed("anthropic", "Anthropic", "auth")]);
    expect(await maybeSendAlert(other, t0 + 26 * HOUR)).toBe("sent");
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(3);
  });

  it("clears state on healthy run, none when no state", async () => {
    await maybeSendAlert(blockedReport(), Date.now());
    expect(await maybeSendAlert(healthy(), Date.now())).toBe("cleared");
    expect(readAlertState()).toBeNull();
    expect(await maybeSendAlert(healthy(), Date.now())).toBe("none");
  });

  it("never emails for optional-only failures", async () => {
    const r = report([res({ id: "slack", label: "Slack", severity: "optional", status: "failed", failureKind: "auth" })]);
    expect(await maybeSendAlert(r, Date.now())).toBe("none");
    expect(sendErrorAlertEmail).not.toHaveBeenCalled();
  });

  it("falls back to Slack when email fails; stores state, next call skipped", async () => {
    sendErrorAlertEmail.mockResolvedValue(false);
    const t0 = Date.now();
    expect(await maybeSendAlert(blockedReport(), t0)).toBe("fallback");
    expect(notifySlack).toHaveBeenCalledTimes(1);
    expect(String(notifySlack.mock.calls[0][0])).toContain("Jira");
    expect(readAlertState()?.signature).toBe("github:auth|jira:unreachable");
    expect(await maybeSendAlert(blockedReport(), t0 + HOUR)).toBe("skipped");
  });

  it("when Slack also throws: fallback, no throw, state not stored", async () => {
    sendErrorAlertEmail.mockResolvedValue(false);
    notifySlack.mockRejectedValue(new Error("slack down"));
    expect(await maybeSendAlert(blockedReport(), Date.now())).toBe("fallback");
    expect(readAlertState()).toBeNull();
  });

  it("when email throws, still never throws", async () => {
    sendErrorAlertEmail.mockRejectedValue(new Error("smtp"));
    notifySlack.mockRejectedValue(new Error("slack"));
    await expect(maybeSendAlert(blockedReport(), Date.now())).resolves.toBe("fallback");
    expect(readAlertState()).toBeNull();
  });

  it("Slack resolving false counts as not delivered: no state stored", async () => {
    sendErrorAlertEmail.mockResolvedValue(false);
    notifySlack.mockResolvedValue(false);
    expect(await maybeSendAlert(blockedReport(), Date.now())).toBe("fallback");
    expect(readAlertState()).toBeNull();
  });

  it("Slack resolving true stores state; next call within 24h is skipped", async () => {
    sendErrorAlertEmail.mockResolvedValue(false);
    notifySlack.mockResolvedValue(true);
    const t0 = Date.now();
    expect(await maybeSendAlert(blockedReport(), t0)).toBe("fallback");
    expect(readAlertState()).not.toBeNull();
    expect(await maybeSendAlert(blockedReport(), t0 + HOUR)).toBe("skipped");
  });

  it("state-write failure after a successful email still returns sent", async () => {
    const blocker = path.join(dir, "not-a-dir");
    fs.writeFileSync(blocker, "x");
    process.env.DIAGNOSTICS_DIR = blocker;
    expect(await maybeSendAlert(blockedReport(), Date.now())).toBe("sent");
  });

  it("redacts secrets in the body", async () => {
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const r = report([failed("anthropic", "Anthropic", "auth", `key ${secret} rejected`)]);
    await maybeSendAlert(r, Date.now());
    const body = sendErrorAlertEmail.mock.calls[0][1] as string;
    expect(body).not.toContain(secret);
  });
});

describe("email timeout (I1)", () => {
  it("caps email at ~20s, treats it as not delivered and falls back to Slack", async () => {
    vi.useFakeTimers();
    try {
      sendErrorAlertEmail.mockReset().mockImplementation(() => new Promise(() => {}));
      const p = maybeSendAlert(blockedReport(), Date.now());
      await vi.advanceTimersByTimeAsync(21_000);
      expect(await p).toBe("fallback");
      expect(notifySlack).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dedupe edge cases (M1)", () => {
  it("treats a sentAt in the future as expired", async () => {
    const now = Date.now();
    await maybeSendAlert(blockedReport(), now + 2 * HOUR);
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(1);
    await maybeSendAlert(blockedReport(), now);
    expect(sendErrorAlertEmail).toHaveBeenCalledTimes(2);
  });
});

describe("sendTestAlert", () => {
  it("reports email true and slack null when Slack is not configured", async () => {
    delete process.env.SLACK_WEBHOOK_URL;
    expect(await sendTestAlert()).toEqual({ email: true, slack: null });
    expect(sendEmail.mock.calls[0][0]).toContain("[TEST]");
    expect(notifySlack).not.toHaveBeenCalled();
    sendEmail.mockResolvedValue(false);
    expect(await sendTestAlert()).toEqual({ email: false, slack: null });
  });
  it("posts a [TEST] Slack line when configured; true only on real delivery", async () => {
    process.env.SLACK_WEBHOOK_URL = "https://hooks.example/x";
    try {
      expect(await sendTestAlert()).toEqual({ email: true, slack: true });
      expect(String(notifySlack.mock.calls[0][0])).toContain("[TEST]");
      notifySlack.mockResolvedValue(false);
      expect((await sendTestAlert()).slack).toBe(false);
      notifySlack.mockRejectedValue(new Error("x"));
      expect((await sendTestAlert()).slack).toBe(false);
    } finally {
      delete process.env.SLACK_WEBHOOK_URL;
    }
  });
});
