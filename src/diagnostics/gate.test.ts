import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckResult, DiagnosticsReport } from "./types.js";

const runDiagnostics = vi.fn();
vi.mock("./run.js", () => ({ runDiagnostics: (...a: unknown[]) => runDiagnostics(...a) }));

import { UNGATED_COMMANDS, criticalGate } from "./gate.js";

function mk(id: CheckResult["id"], severity: CheckResult["severity"], status: CheckResult["status"], kind?: CheckResult["failureKind"], message: string = status): CheckResult {
  return { id, label: id.toUpperCase(), severity, status, failureKind: kind, message, durationMs: 1, ranAt: "t" };
}
function report(results: CheckResult[]): DiagnosticsReport {
  return {
    results,
    blocked: results.some((r) => r.severity === "critical" && r.status === "failed"),
    warnings: [],
    ranAt: "t",
  };
}

beforeEach(() => {
  runDiagnostics.mockReset();
});

describe("criticalGate", () => {
  it("ungated set is exactly scan:rules and cost-report", () => {
    expect([...UNGATED_COMMANDS].sort()).toEqual(["cost-report", "scan:rules"]);
  });

  it("every other registered CLI command is gated", async () => {
    runDiagnostics.mockResolvedValue(report([mk("jira", "critical", "ok")]));
    const commands = ["scan", "triage", "triage:reports", "fix", "review", "deploy", "resolve-conflicts", "release", "sync:jira", "fix:all", "review:deploy", "orchestrate"];
    for (const c of commands) {
      expect(UNGATED_COMMANDS.has(c)).toBe(false);
      await criticalGate(c);
    }
    expect(runDiagnostics).toHaveBeenCalledTimes(commands.length);
  });

  it("does not run diagnostics for ungated commands", async () => {
    for (const c of UNGATED_COMMANDS) expect(await criticalGate(c)).toEqual({ allowed: true });
    expect(runDiagnostics).not.toHaveBeenCalled();
  });

  it("allows when critical checks are healthy, using critical scope", async () => {
    runDiagnostics.mockResolvedValue(report([mk("jira", "critical", "ok")]));
    expect(await criticalGate("triage")).toEqual({ allowed: true });
    expect(runDiagnostics).toHaveBeenCalledWith({ scope: "critical" });
  });

  it("allows when only optional services fail", async () => {
    runDiagnostics.mockResolvedValue(report([mk("jira", "critical", "ok"), mk("smtp", "optional", "failed", "auth")]));
    expect(await criticalGate("fix")).toEqual({ allowed: true });
  });

  it("blocks with a single-line reason naming each failing service and kind", async () => {
    const jira = mk("jira", "critical", "failed", "auth", "bad\ntoken");
    const gh = mk("github", "critical", "failed", "unreachable");
    runDiagnostics.mockResolvedValue(report([jira, gh, mk("anthropic", "critical", "ok")]));
    const res = await criticalGate("orchestrate");
    expect(res.allowed).toBe(false);
    if (res.allowed) return;
    expect(res.failures).toEqual([jira, gh]);
    expect(res.reason).not.toMatch(/\n/);
    expect(res.reason).toContain("JIRA");
    expect(res.reason).toContain("auth");
    expect(res.reason).toContain("GITHUB");
    expect(res.reason).toContain("unreachable");
    expect(res.reason).not.toContain("ANTHROPIC");
  });

  it("fails open when diagnostics itself throws unexpectedly", async () => {
    runDiagnostics.mockImplementation(() => {
      throw new Error("EACCES: infra down");
    });
    expect(await criticalGate("scan")).toEqual({ allowed: true });
  });
});
