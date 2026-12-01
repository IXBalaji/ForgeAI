import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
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
    const f = path.join(dir, "latest.json");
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
  it("a waiter takes over a lock that goes stale instead of returning ran:false", async () => {
    const lock = path.join(dir, "run.lock");
    fs.writeFileSync(lock, "99999999 1"); // another (dead) owner, fresh mtime
    const fn = vi.fn(async () => 5);
    const r = await withRunLock(fn, { staleMs: 150, waitMs: 3000, pollMs: 10 });
    expect(r).toEqual({ ran: true, value: 5 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(lock)).toBe(false);
  });
  it("returns ran:false when a live holder releases while we wait", async () => {
    const lock = path.join(dir, "run.lock");
    fs.writeFileSync(lock, "99999999 1");
    setTimeout(() => fs.unlinkSync(lock), 60);
    const fn = vi.fn(async () => 1);
    expect(await withRunLock(fn, { staleMs: 5000, waitMs: 3000, pollMs: 10 })).toEqual({ ran: false });
    expect(fn).not.toHaveBeenCalled();
  });
  it("writes our pid into the lock and does not delete a lock now owned by another pid", async () => {
    const lock = path.join(dir, "run.lock");
    await withRunLock(async () => {
      expect(fs.readFileSync(lock, "utf8").split(" ")[0]).toBe(String(process.pid));
      fs.writeFileSync(lock, "99999999 1"); // someone took it over
    }, opts);
    expect(fs.readFileSync(lock, "utf8")).toBe("99999999 1");
  });
  it("runs fn once, without the lock, on a non-EEXIST lock error (e.g. EACCES)", async () => {
    const spy = vi.spyOn(fs, "openSync").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    });
    try {
      const fn = vi.fn(async () => 3);
      expect(await withRunLock(fn, opts)).toEqual({ ran: true, value: 3 });
      expect(fn).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it("runs fn once when the diagnostics dir cannot be created", async () => {
    const file = path.join(dir, "afile");
    fs.writeFileSync(file, "x");
    process.env.DIAGNOSTICS_DIR = path.join(file, "sub");
    const fn = vi.fn(async () => 9);
    expect(await withRunLock(fn, opts)).toEqual({ ran: true, value: 9 });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(readReport()).toBeNull();
  });
});

describe("diagnosticsDir", () => {
  it("resolves a relative DIAGNOSTICS_DIR against the cwd", async () => {
    process.env.DIAGNOSTICS_DIR = path.join("rel", "x");
    const { diagnosticsDir } = await import("./store.js");
    expect(diagnosticsDir()).toBe(path.resolve(process.cwd(), "rel", "x"));
  });
});
