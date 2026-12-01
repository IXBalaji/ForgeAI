import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getBlockingFailures,
  getWarnings,
  isStale,
  readCachedReport,
  evaluateStartGate,
  isSameOrigin,
  createRunGuard,
  type CheckResult,
  type DiagnosticsReport,
} from "./diagnostics";

function result(over: Partial<CheckResult>): CheckResult {
  return {
    id: "jira",
    label: "Jira",
    severity: "critical",
    status: "ok",
    message: "",
    durationMs: 1,
    ranAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function report(results: CheckResult[], ranAt = new Date().toISOString()): DiagnosticsReport {
  return { results, blocked: false, warnings: [], ranAt };
}

const OLD = "2020-01-01T00:00:00.000Z";

describe("getBlockingFailures / getWarnings", () => {
  const r = report([
    result({ id: "jira", status: "failed", failureKind: "auth" }),
    result({ id: "github", status: "ok" }),
    result({ id: "anthropic", status: "not_configured" }),
    result({ id: "smtp", severity: "optional", status: "failed" }),
    result({ id: "slack", severity: "optional", status: "not_configured" }),
    result({ id: "langsmith", severity: "optional", status: "ok" }),
  ]);

  it("returns only failed critical results", () => {
    expect(getBlockingFailures(r).map((x) => x.id)).toEqual(["jira"]);
  });
  it("returns failed or not_configured optional results", () => {
    expect(getWarnings(r).map((x) => x.id)).toEqual(["smtp", "slack"]);
  });
  it("returns [] for null", () => {
    expect(getBlockingFailures(null)).toEqual([]);
    expect(getWarnings(null)).toEqual([]);
  });
});

describe("isStale", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  it("is false for null", () => expect(isStale(null, now)).toBe(false));
  it("is false at 59 minutes", () => {
    expect(isStale(report([], new Date(now - 59 * 60_000).toISOString()), now)).toBe(false);
  });
  it("is true at 61 minutes", () => {
    expect(isStale(report([], new Date(now - 61 * 60_000).toISOString()), now)).toBe(true);
  });
});

describe("readCachedReport", () => {
  let dir: string;
  const prev = process.env.DIAGNOSTICS_DIR;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-web-"));
    process.env.DIAGNOSTICS_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.DIAGNOSTICS_DIR;
    else process.env.DIAGNOSTICS_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads a valid report", () => {
    const r = report([result({})]);
    fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(r));
    expect(readCachedReport()).toEqual(r);
  });
  it("drops malformed result entries so consumers cannot throw", () => {
    const good = result({ id: "github", status: "failed" });
    fs.writeFileSync(
      path.join(dir, "latest.json"),
      JSON.stringify({ ...report([]), results: [null, "garbage", { id: 1 }, { id: "jira" }, good, 5] }),
    );
    const r = readCachedReport();
    expect(r?.results).toEqual([good]);
    expect(() => getWarnings(r)).not.toThrow();
    expect(() => getBlockingFailures(r)).not.toThrow();
  });
  it("resolves a relative DIAGNOSTICS_DIR against the repo root, not web/", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "diag-root-"));
    const prevRoot = process.env.ORCHESTRATOR_REPO_ROOT;
    try {
      fs.mkdirSync(path.join(root, "rel", "d"), { recursive: true });
      const r = report([result({})]);
      fs.writeFileSync(path.join(root, "rel", "d", "latest.json"), JSON.stringify(r));
      process.env.ORCHESTRATOR_REPO_ROOT = root;
      process.env.DIAGNOSTICS_DIR = path.join("rel", "d");
      expect(readCachedReport()).toEqual(r);
    } finally {
      if (prevRoot === undefined) delete process.env.ORCHESTRATOR_REPO_ROOT;
      else process.env.ORCHESTRATOR_REPO_ROOT = prevRoot;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("returns null when missing", () => expect(readCachedReport()).toBeNull());
  it("returns null for invalid JSON", () => {
    fs.writeFileSync(path.join(dir, "latest.json"), "{nope");
    expect(readCachedReport()).toBeNull();
  });
  it("returns null for wrong shape", () => {
    fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify({ foo: 1 }));
    expect(readCachedReport()).toBeNull();
  });
});

describe("evaluateStartGate", () => {
  let dir: string;
  const prev = process.env.DIAGNOSTICS_DIR;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-gate-"));
    process.env.DIAGNOSTICS_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.DIAGNOSTICS_DIR;
    else process.env.DIAGNOSTICS_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const write = (r: DiagnosticsReport) =>
    fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(r));

  it("blocks when a critical check failed", async () => {
    write(report([result({ id: "jira", status: "failed" })]));
    const run = vi.fn().mockResolvedValue({ exitCode: 0 });
    const gate = await evaluateStartGate(run);
    expect(run).toHaveBeenCalledWith(["--critical-only"]);
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) expect(gate.failures.map((f) => f.id)).toEqual(["jira"]);
  });
  it("allows a healthy report", async () => {
    write(report([result({ status: "ok" })]));
    expect(await evaluateStartGate(async () => ({ exitCode: 0 }))).toEqual({ allowed: true });
  });
  it("fails open with a warning on CLI error, ignoring an older blocked cache", async () => {
    write(report([result({ status: "failed" })], OLD));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await evaluateStartGate(async () => ({ error: "boom" }))).toEqual({ allowed: true });
    expect(warn).toHaveBeenCalled();
  });
  it("fails open on non-zero exit", async () => {
    write(report([result({ status: "failed" })], OLD));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await evaluateStartGate(async () => ({ exitCode: 1 }))).toEqual({ allowed: true });
    expect(warn).toHaveBeenCalled();
  });
  it("fails open with a warning when no report is readable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await evaluateStartGate(async () => ({ exitCode: 0 }))).toEqual({ allowed: true });
    expect(warn).toHaveBeenCalled();
  });
  it("a fresh blocked cache after a timeout still blocks", async () => {
    const run = vi.fn(async () => {
      write(report([result({ id: "jira", status: "failed" })], new Date(Date.now() + 1000).toISOString()));
      return { error: "Diagnostics timed out" };
    });
    const gate = await evaluateStartGate(run);
    expect(gate.allowed).toBe(false);
  });
  it("a fresh blocked cache after a non-zero exit still blocks", async () => {
    const run = vi.fn(async () => {
      write(report([result({ id: "jira", status: "failed" })], new Date(Date.now() + 1000).toISOString()));
      return { exitCode: 1 };
    });
    expect((await evaluateStartGate(run)).allowed).toBe(false);
  });
  it("a fresh healthy cache after a timeout allows", async () => {
    const run = vi.fn(async () => {
      write(report([result({ status: "ok" })], new Date(Date.now() + 1000).toISOString()));
      return { error: "Diagnostics timed out" };
    });
    expect(await evaluateStartGate(run)).toEqual({ allowed: true });
  });
  it("a stale blocked cache after a timeout allows and warns", async () => {
    write(report([result({ status: "failed" })], OLD));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await evaluateStartGate(async () => ({ error: "Diagnostics timed out" }))).toEqual({ allowed: true });
    expect(warn).toHaveBeenCalled();
  });
  it("allows when only optional checks failed", async () => {
    write(report([result({ id: "smtp", severity: "optional", status: "failed" })]));
    expect(await evaluateStartGate(async () => ({ exitCode: 0 }))).toEqual({ allowed: true });
  });
});

describe("isSameOrigin", () => {
  it("allows matching host", () => expect(isSameOrigin("http://localhost:3000", "localhost:3000")).toBe(true));
  it("rejects a different host", () => expect(isSameOrigin("http://evil.example", "localhost:3000")).toBe(false));
  it("allows a missing origin", () => expect(isSameOrigin(null, "localhost:3000")).toBe(true));
  it("rejects a malformed origin", () => expect(isSameOrigin("not a url", "localhost:3000")).toBe(false));
});

describe("createRunGuard", () => {
  it("shares one in-flight run between concurrent calls", async () => {
    let release!: (v: { exitCode: number }) => void;
    const run = vi.fn(() => new Promise<{ exitCode: number }>((r) => (release = r)));
    const guard = createRunGuard({ run, now: () => 0 });
    const a = guard();
    const b = guard();
    await Promise.resolve(); // run is now started on a microtask
    release({ exitCode: 0 });
    expect(await a).toEqual({ exitCode: 0 });
    expect(await b).toEqual({ exitCode: 0 });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("skips within 5 s and runs again after", async () => {
    let t = 1000;
    const run = vi.fn(async () => ({ exitCode: 0 }));
    const guard = createRunGuard({ run, now: () => t });
    await guard();
    t += 4000;
    expect(await guard()).toEqual({ skipped: true });
    expect(run).toHaveBeenCalledTimes(1);
    t += 2000;
    expect(await guard()).toEqual({ exitCode: 0 });
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("a synchronous throw from run does not poison the guard", async () => {
    const run = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("sync");
      })
      .mockResolvedValueOnce({ exitCode: 0 });
    const guard = createRunGuard({ run: run as never, now: () => 0 });
    expect(await guard()).toEqual({ error: "Diagnostics run failed" });
    expect(await guard()).toEqual({ exitCode: 0 });
  });
  it("a failed run does not poison the guard", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce({ error: "boom" })
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValueOnce({ exitCode: 0 });
    const guard = createRunGuard({ run, now: () => 0 });
    expect(await guard()).toEqual({ error: "boom" });
    expect(await guard()).toEqual({ error: "Diagnostics run failed" });
    expect(await guard()).toEqual({ exitCode: 0 });
    expect(run).toHaveBeenCalledTimes(3);
  });
});
