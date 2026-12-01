import { describe, it, expect } from "vitest";
import {
  formatCheckedAgo,
  formatFailureLine,
  formatResultLine,
  type CheckResult,
  type DiagnosticsReport,
} from "./diagnostics-shared";

function result(over: Partial<CheckResult>): CheckResult {
  return {
    id: "smtp",
    label: "SMTP",
    severity: "optional",
    status: "failed",
    message: "login failed",
    durationMs: 1,
    ranAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

describe("formatResultLine", () => {
  it("includes the failure kind for failed checks", () => {
    expect(formatResultLine(result({ failureKind: "auth" }))).toBe("SMTP: login failed (auth)");
  });
  it("omits the kind when absent", () => {
    expect(formatResultLine(result({}))).toBe("SMTP: login failed");
  });
  it("renders not configured", () => {
    expect(formatResultLine(result({ label: "LangSmith", status: "not_configured", message: "" }))).toBe(
      "LangSmith: not configured",
    );
  });
});

describe("formatFailureLine", () => {
  it("formats label, message and kind", () => {
    expect(formatFailureLine({ label: "Jira", message: "Jira rejected the credentials", failureKind: "auth" })).toBe(
      "Jira: Jira rejected the credentials (auth)",
    );
    expect(formatFailureLine({ label: "Jira", message: "boom" })).toBe("Jira: boom");
  });
});

describe("formatCheckedAgo", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const at = (iso: string) => ({ ranAt: iso }) as DiagnosticsReport;
  it("handles under a minute", () => {
    expect(formatCheckedAgo(at("2026-12-01T11:59:40.000Z"), now)).toBe("less than a minute ago");
  });
  it("handles minutes", () => {
    expect(formatCheckedAgo(at("2026-12-01T11:55:00.000Z"), now)).toBe("5 minutes ago");
    expect(formatCheckedAgo(at("2026-12-01T11:59:00.000Z"), now)).toBe("1 minute ago");
  });
  it("handles hours and days", () => {
    expect(formatCheckedAgo(at("2026-12-01T09:00:00.000Z"), now)).toBe("3 hours ago");
    expect(formatCheckedAgo(at("2026-11-29T12:00:00.000Z"), now)).toBe("2 days ago");
  });
  it("handles invalid dates", () => {
    expect(formatCheckedAgo(at("nope"), now)).toBe("at an unknown time");
  });
});
