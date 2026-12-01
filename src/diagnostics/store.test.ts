import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readReport,
  writeReport,
  readAlertState,
  writeAlertState,
  withRunLock,
} from "./store.js";
import type { DiagnosticsReport } from "./types.js";

let dir: string;
const report: DiagnosticsReport = {
  results: [],
  blocked: false,
  warnings: [],
  ranAt: "2026-12-01T00:00:00.000Z",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-store-"));
  process.env.DIAGNOSTICS_DIR = dir;
});
afterEach(() => {
  delete process.env.DIAGNOSTICS_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("report cache", () => {
  it("round-trips", () => {
    writeReport(report);
    expect(readReport()).toEqual(report);
  });
  it("returns null for missing, empty, half-written, wrong shape", () => {
    expect(readReport()).toBeNull();
    const f = path.join(dir, "last-run.json");
    fs.writeFileSync(f, "");
    expect(readReport()).toBeNull();
    fs.writeFileSync(f, "{");
    expect(readReport()).toBeNull();
    fs.writeFileSync(f, JSON.stringify({ foo: 1 }));
    expect(readReport()).toBeNull();
  });
  it("leaves no tmp file", () => {
    writeReport(report);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("alert state", () => {
  it("null for missing/corrupt, clearable", () => {
    expect(readAlertState()).toBeNull();
    fs.writeFileSync(path.join(dir, "alert-state.json"), "{");
    expect(readAlertState()).toBeNull();
    writeAlertState({ signature: "a", sentAt: "t" });
    expect(readAlertState()).toEqual({ signature: "a", sentAt: "t" });
    writeAlertState(null);
    expect(readAlertState()).toBeNull();
  });
});

describe("withRunLock", () => {
  const opts = { staleMs: 5000, waitMs: 2000, pollMs: 10 };
  it("only one of two concurrent calls runs", async () => {
    const slow = async () => {
      await sleep(100);
      return 1;
    };
    const [a, b] = await Promise.all([
      withRunLock(slow, opts),
      withRunLock(slow, opts),
    ]);
    expect([a.ran, b.ran].sort()).toEqual([false, true]);
    expect(fs.existsSync(path.join(dir, "run.lock"))).toBe(false);
  });
  it("takes over a stale lock", async () => {
    const lock = path.join(dir, "run.lock");
    fs.writeFileSync(lock, "1 0");
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lock, old, old);
    const r = await withRunLock(async () => 7, { staleMs: 50, waitMs: 500, pollMs: 10 });
    expect(r).toEqual({ ran: true, value: 7 });
  });
  it("releases when fn throws", async () => {
    await expect(
      withRunLock(async () => {
        throw new Error("x");
      }, opts),
    ).rejects.toThrow("x");
    expect(fs.existsSync(path.join(dir, "run.lock"))).toBe(false);
  });
});
