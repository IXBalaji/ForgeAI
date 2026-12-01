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

  it("an unwritable DIAGNOSTICS_DIR does not throw and still blocks on a failed critical", async () => {
    const file = path.join(process.env.DIAGNOSTICS_DIR!, "afile");
    fs.writeFileSync(file, "x");
    process.env.DIAGNOSTICS_DIR = path.join(file, "sub");
    behavior.jira = async () => mk("jira", "critical", "failed");
    const r = await runDiagnostics();
    expect(r.blocked).toBe(true);
    process.env.DIAGNOSTICS_DIR = path.join(file, "sub");
    behavior.jira = async () => mk("jira", "critical", "ok");
    expect((await runDiagnostics({ scope: "critical" })).blocked).toBe(false);
  });

  describe("lock loser", () => {
    const lockOpts = { staleMs: 60_000, waitMs: 3000, pollMs: 10 };
    const lockFile = () => path.join(process.env.DIAGNOSTICS_DIR!, "run.lock");
    const full = (ranAt: string, over: Partial<Record<CheckId, CheckResult["status"]>> = {}) => ({
      results: [
        ...(["jira", "github", "anthropic"] as CheckId[]).map((id) => ({ ...mk(id, "critical", over[id] ?? "ok"), ranAt })),
        ...(["smtp", "langsmith", "slack"] as CheckId[]).map((id) => ({ ...mk(id, "optional", over[id] ?? "ok"), ranAt })),
      ],
      blocked: false,
      warnings: [],
      ranAt,
    });
    function holderReleases(afterMs: number, cache: ReturnType<typeof full> | null) {
      fs.writeFileSync(lockFile(), "99999999 1");
      setTimeout(() => {
        if (cache) writeReport(cache);
        fs.unlinkSync(lockFile());
      }, afterMs);
    }

    it("reuses a cache the holder wrote after we started", async () => {
      holderReleases(60, full(new Date(Date.now() + 5000).toISOString()));
      const r = await runDiagnostics({ lockOpts });
      expect(calls).toEqual([]);
      expect(r.results).toHaveLength(6);
    });
    it("runs the checks itself when the cache is older than the call", async () => {
      holderReleases(60, full("2020-01-01T00:00:00.000Z"));
      await runDiagnostics({ lockOpts });
      expect(calls.sort()).toEqual(["anthropic", "github", "jira", "langsmith", "slack", "smtp"]);
    });
    it("runs the checks itself when there is no cache (R6)", async () => {
      holderReleases(60, null);
      await runDiagnostics({ lockOpts });
      expect(calls).toHaveLength(6);
    });
    it("runs the checks itself when a fresh cache lacks the requested scope entries", async () => {
      const partial = full(new Date(Date.now() + 5000).toISOString());
      partial.results = partial.results.filter((x) => x.id !== "anthropic");
      holderReleases(60, partial);
      await runDiagnostics({ scope: "critical", lockOpts });
      expect(calls.sort()).toEqual(["anthropic", "github", "jira"]);
    });
    it("runs the checks itself when the wait times out on a live lock", async () => {
      fs.writeFileSync(lockFile(), "99999999 1");
      writeReport(full("2020-01-01T00:00:00.000Z"));
      await runDiagnostics({ lockOpts: { staleMs: 60_000, waitMs: 80, pollMs: 10 } });
      expect(calls).toHaveLength(6);
    });
  });
});
