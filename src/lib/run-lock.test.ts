import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakePgModule, fakePgStats, isKeyLocked, resetFakePg } from "../test-support/fake-pg.js";

vi.mock("pg", async () => (await import("../test-support/fake-pg.js")).fakePgModule);
vi.mock("./logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// pg is faked; the database name matters because advisory locks are per database.
process.env.DATABASE_URL = "postgres://fake/forge_test";
const sameDb = () => new fakePgModule.Client({ connectionString: process.env.DATABASE_URL });

beforeEach(() => {
  resetFakePg();
});

describe("acquireRunLock", () => {
  it("second acquireRunLock returns null while first is held", async () => {
    const { acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    const first = await acquireRunLock("c1");
    expect(first).not.toBeNull();
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(true);

    const second = await acquireRunLock("c2");
    expect(second).toBeNull();
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(true); // the blocked attempt did not disturb the holder

    await first!.release();
  });

  it("lock free again after release()", async () => {
    const { acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    const first = await acquireRunLock("c1");
    await first!.release();
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false);

    const again = await acquireRunLock("c2");
    expect(again).not.toBeNull();
    await again!.release();
    await again!.release(); // idempotent
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false);
  });

  it("lock freed when the holding client connection ends", async () => {
    const { acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    // Simulate another process holding the lock on its own connection, then dying.
    const other = sameDb();
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    expect(await acquireRunLock("c1")).toBeNull();

    await other.end();
    const mine = await acquireRunLock("c1");
    expect(mine).not.toBeNull();
    await mine!.release();
  });

  it("propagates connection errors (not reported as 'busy')", async () => {
    const { acquireRunLock } = await import("./run-lock.js");
    fakePgStats.failConnect = true;
    await expect(acquireRunLock("c1")).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("isRunLockHeld", () => {
  it("true while held, false when free, and leaves the lock free afterwards", async () => {
    const { acquireRunLock, isRunLockHeld, RUN_LOCK_KEY } = await import("./run-lock.js");
    expect(await isRunLockHeld()).toBe(false);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false); // probe released its try-lock

    const held = await acquireRunLock("c1");
    expect(await isRunLockHeld()).toBe(true);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(true); // holder still owns it

    await held!.release();
    expect(await isRunLockHeld()).toBe(false);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false);
  });
});

describe("fix round 1: read-only probe + retry", () => {
  it("advisoryLockIds splits the bigint key into unsigned high/low 32 bits", async () => {
    const { advisoryLockIds, RUN_LOCK_KEY } = await import("./run-lock.js");
    expect(advisoryLockIds(RUN_LOCK_KEY)).toEqual({ classid: 0, objid: 7311001 });
    expect(advisoryLockIds(2 ** 32 + 5)).toEqual({ classid: 1, objid: 5 });
    expect(advisoryLockIds(-1)).toEqual({ classid: 0xffffffff, objid: 0xffffffff });
    expect(advisoryLockIds(-(2n ** 63n))).toEqual({ classid: 0x80000000, objid: 0 });
  });

  it("the probe is read-only: it never issues a try-lock", async () => {
    const { isRunLockHeld } = await import("./run-lock.js");
    await isRunLockHeld();
    expect(fakePgStats.tryLocks).toBe(0);
  });

  it("a probe running while the lock is free never makes a concurrent acquire fail", async () => {
    const { acquireRunLock, isRunLockHeld } = await import("./run-lock.js");
    const [p1, lock, p2] = await Promise.all([isRunLockHeld(), acquireRunLock("c1"), isRunLockHeld()]);
    expect(lock).not.toBeNull();
    expect(fakePgStats.tryLocks).toBe(1); // only the acquire tried to lock
    expect(typeof p1).toBe("boolean");
    expect(typeof p2).toBe("boolean");
    await lock!.release();
  });

  it("two concurrent probes both report false when free", async () => {
    const { isRunLockHeld } = await import("./run-lock.js");
    expect(await Promise.all([isRunLockHeld(), isRunLockHeld()])).toEqual([false, false]);
  });

  it("probe reports true while held (also by another connection)", async () => {
    const { isRunLockHeld, RUN_LOCK_KEY } = await import("./run-lock.js");
    const other = sameDb();
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    expect(await Promise.all([isRunLockHeld(), isRunLockHeld()])).toEqual([true, true]);
    await other.end();
    expect(await isRunLockHeld()).toBe(false);
  });

  it("acquire succeeds when the lock is held only briefly (released after ~100 ms)", async () => {
    const { acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    const other = sameDb();
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    setTimeout(() => void other.end(), 100);

    const lock = await acquireRunLock("c1");
    expect(lock).not.toBeNull();
    expect(fakePgStats.tryLocks).toBeGreaterThanOrEqual(3); // holder + failed attempt + successful retry
    await lock!.release();
  });

  it("gives up after 3 attempts when the lock stays held", async () => {
    const { acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    const other = sameDb();
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    const tries = fakePgStats.tryLocks;
    expect(await acquireRunLock("c1")).toBeNull();
    expect(fakePgStats.tryLocks - tries).toBe(3);
    await other.end();
  });
});

describe("fix round 2: probe is scoped to the current database", () => {
  it("same key held in a DIFFERENT database → probe reports not held, and acquire still succeeds", async () => {
    const { isRunLockHeld, acquireRunLock, RUN_LOCK_KEY } = await import("./run-lock.js");
    const otherDb = new fakePgModule.Client({ connectionString: "postgres://fake/some_other_db" });
    await otherDb.connect();
    await otherDb.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    expect(isKeyLocked(RUN_LOCK_KEY, "some_other_db")).toBe(true);

    expect(await isRunLockHeld()).toBe(false);
    const lock = await acquireRunLock("c1");
    expect(lock).not.toBeNull();
    await lock!.release();
    await otherDb.end();
  });

  it("same key held in the SAME database → probe reports held", async () => {
    const { isRunLockHeld, RUN_LOCK_KEY } = await import("./run-lock.js");
    const other = sameDb();
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    expect(isKeyLocked(RUN_LOCK_KEY, "forge_test")).toBe(true);
    expect(await isRunLockHeld()).toBe(true);
    await other.end();
  });

  it("the probe SQL filters on the current database", async () => {
    const { RUN_LOCK_PROBE_SQL } = await import("./run-lock.js");
    expect(RUN_LOCK_PROBE_SQL).toContain("database = (select oid from pg_database where datname = current_database())");
  });
});

describe("RunLockError", () => {
  it("names the running cycle when known", async () => {
    const { runLockBusyMessage, RUN_LOCK_BUSY_MESSAGE } = await import("./run-lock.js");
    expect(runLockBusyMessage("abc-1")).toBe("Another cycle (abc-1) is running — only one cycle can run at a time.");
    expect(runLockBusyMessage(null)).toBe(RUN_LOCK_BUSY_MESSAGE);
  });

  it("carries the busy message and is categorized 'busy'", async () => {
    const { RunLockError, RUN_LOCK_BUSY_MESSAGE } = await import("./run-lock.js");
    const { categorizeCycleFailure } = await import("../orchestrator/failure-category.js");
    const err = new RunLockError();
    expect(err.message).toBe("Another cycle is running — only one cycle can run at a time.");
    expect(RUN_LOCK_BUSY_MESSAGE).toBe(err.message);
    expect(categorizeCycleFailure(err)).toEqual({ category: "busy", reason: err.message });
  });
});

describe("RUN_LOCK_KEY", () => {
  it("matches the copy in web/lib/run-registry.ts", async () => {
    const { RUN_LOCK_KEY } = await import("./run-lock.js");
    const webSource = readFileSync(join(__dirname, "..", "..", "web", "lib", "run-registry.ts"), "utf-8");
    const match = webSource.match(/export const RUN_LOCK_KEY\s*=\s*(\d+)/);
    expect(match, "web/lib/run-registry.ts must export RUN_LOCK_KEY").not.toBeNull();
    expect(Number(match![1])).toBe(RUN_LOCK_KEY);
    expect(RUN_LOCK_KEY).toBe(7311001);
  });
});
