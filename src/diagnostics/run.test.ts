import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckId, CheckResult } from "./types.js";

const calls: string[] = [];
const behavior: Record<string, () => Promise<CheckResult>> = {};

function mk(id: CheckId, severity: "critical" | "optional", status: CheckResult["status"] = "ok"): CheckResult {
  return { id, label: id, severity, status, message: status, durationMs: 1, ranAt: new Date().toISOString() };
}
function mock(id: CheckId, severity: "critical" | "optional") {
  return async () => {
    calls.push(id);
    await new Promise((r) => setTimeout(r, 20));
    return behavior[id] ? behavior[id]() : mk(id, severity);
  };
}

vi.mock("./checks-critical.js", () => ({
  checkJira: mock("jira", "critical"),
  checkGithub: mock("github", "critical"),
  checkAnthropic: mock("anthropic", "critical"),
}));
vi.mock("./checks-optional.js", () => ({
  checkSmtp: mock("smtp", "optional"),
  checkLangsmith: mock("langsmith", "optional"),
  checkSlack: mock("slack", "optional"),
}));
const maybeSendAlert = vi.fn(async () => "none");
vi.mock("./alert.js", () => ({ maybeSendAlert: (...a: unknown[]) => maybeSendAlert(...(a as [])) }));

import { runDiagnostics } from "./run.js";
import { readReport, writeReport } from "./store.js";

beforeEach(() => {
  calls.length = 0;
  for (const k of Object.keys(behavior)) delete behavior[k];
  maybeSendAlert.mockClear();
  process.env.DIAGNOSTICS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "diag-run-"));
});

describe("runDiagnostics", () => {
  it("scope all runs six checks", async () => {
    const r = await runDiagnostics();
    expect(calls.sort()).toEqual(["anthropic", "github", "jira", "langsmith", "slack", "smtp"]);
    expect(r.results).toHaveLength(6);
    expect(readReport()?.results).toHaveLength(6);
  });

  it("scope critical runs three and keeps old optional entries", async () => {
    const old = { ...mk("smtp", "optional"), ranAt: "2020-01-01T00:00:00.000Z" };
    writeReport({ results: [old], blocked: false, warnings: [], ranAt: old.ranAt });
    const r = await runDiagnostics({ scope: "critical" });
    expect(calls.sort()).toEqual(["anthropic", "github", "jira"]);
    expect(r.results.find((x) => x.id === "smtp")?.ranAt).toBe("2020-01-01T00:00:00.000Z");
    expect(readReport()?.results.find((x) => x.id === "smtp")?.ranAt).toBe("2020-01-01T00:00:00.000Z");
  });

  it("blocked only when critical failed; warnings for optional", async () => {
    behavior.smtp = async () => mk("smtp", "optional", "failed");
    behavior.slack = async () => mk("slack", "optional", "not_configured");
    let r = await runDiagnostics();
    expect(r.blocked).toBe(false);
    expect(r.warnings.sort()).toEqual(["slack", "smtp"]);
    behavior.jira = async () => mk("jira", "critical", "failed");
    r = await runDiagnostics();
    expect(r.blocked).toBe(true);
  });

  it("a throwing check becomes failed/unreachable", async () => {
    behavior.github = async () => {
      throw new Error("boom");
    };
    const r = await runDiagnostics();
    const g = r.results.find((x) => x.id === "github")!;
    expect(g.status).toBe("failed");
    expect(g.failureKind).toBe("unreachable");
    expect(g.severity).toBe("critical");
    expect(r.blocked).toBe(true);
  });

  it("alert false skips alert; default calls once", async () => {
    await runDiagnostics({ alert: false });
    expect(maybeSendAlert).not.toHaveBeenCalled();
    const r = await runDiagnostics();
    expect(maybeSendAlert).toHaveBeenCalledTimes(1);
    expect(maybeSendAlert).toHaveBeenCalledWith(r);
  });

  it("concurrent runs execute checks once", async () => {
    const [a, b] = await Promise.all([runDiagnostics(), runDiagnostics()]);
    expect(calls).toHaveLength(6);
    expect(maybeSendAlert).toHaveBeenCalledTimes(1);
    expect(b).toEqual(a);
  });
});
