import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakePgModule, fakePgStats, isKeyLocked, resetFakePg } from "../test-support/fake-pg.js";

vi.mock("pg", async () => (await import("../test-support/fake-pg.js")).fakePgModule);
vi.mock("./logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

process.env.DATABASE_URL ??= "postgres://fake/fake";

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
    const other = new fakePgModule.Client({});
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

describe("RunLockError", () => {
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
