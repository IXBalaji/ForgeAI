import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePgModule, fakePgStats, isKeyLocked, resetFakePg } from "../../src/test-support/fake-pg";

// Never touch the real repo's .run/ directory: run-registry resolves it from cwd at import time.
const tmp = mkdtempSync(join(tmpdir(), "forge-run-registry-"));
vi.spyOn(process, "cwd").mockReturnValue(tmp);
const LOCK_FILE = join(tmp, ".run", "active.lock");

const state = vi.hoisted(() => ({
  openCycles: [] as Array<{ id: string; startedAt: Date }>,
  inserted: 0,
  pool: null as unknown as { connect(): Promise<unknown> },
}));

vi.mock("./db", () => {
  const chain = () => {
    const q: any = {
      from: () => q,
      where: () => q,
      orderBy: () => q,
      limit: async () => state.openCycles,
      then: (res: (v: unknown) => unknown) => res(state.openCycles),
    };
    return q;
  };
  const db = {
    select: () => chain(),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    insert: () => {
      state.inserted++;
      return { values: () => ({ returning: async () => [{ id: "new-cycle", startedAt: new Date() }] }) };
    },
  };
  return {
    db,
    requireDb: () => db,
    getPgPool: () => state.pool,
  };
});
vi.mock("./diagnostics", () => ({ evaluateStartGate: async () => ({ allowed: true, failures: [] }) }));
const spawnOrchestrator = vi.fn(async () => 4242);
vi.mock("./process-runner", () => ({ spawnOrchestrator: (...a: unknown[]) => spawnOrchestrator(...(a as [])), spawnTestCommand: vi.fn() }));
vi.mock("next/server", () => ({
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, body }) },
}));

const RUN_LOCK_KEY = 7311001;
// Advisory locks are per database: the web pool and the "other process" use the same one.
const WEB_DB_URL = "postgres://fake/forge_web_test";

async function holdLockElsewhere() {
  const other = new fakePgModule.Client({ connectionString: WEB_DB_URL });
  await other.connect();
  await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
  return other;
}

function writeLockFile(record: { cycleId: string; pid: number; startedAt: string }) {
  mkdirSync(join(tmp, ".run"), { recursive: true });
  writeFileSync(LOCK_FILE, JSON.stringify(record), "utf-8");
}

const DEAD_PID = 2147483646;

beforeEach(() => {
  resetFakePg();
  state.pool = new fakePgModule.Pool({ connectionString: WEB_DB_URL });
  state.openCycles = [];
  state.inserted = 0;
  spawnOrchestrator.mockClear();
  rmSync(join(tmp, ".run"), { recursive: true, force: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("isRunLockHeld (web copy)", () => {
  it("true while another session holds the lock, false when free; leaves the lock as it found it", async () => {
    const { isRunLockHeld } = await import("./run-registry");
    expect(await isRunLockHeld()).toBe(false);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false);

    const other = await holdLockElsewhere();
    expect(await isRunLockHeld()).toBe(true);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(true);

    await other.end();
    expect(await isRunLockHeld()).toBe(false);
    expect(isKeyLocked(RUN_LOCK_KEY)).toBe(false);
  });
});

describe("isRunLockHeld (web copy) — read-only probe", () => {
  it("never issues a try-lock; two concurrent probes report false when free, true while held", async () => {
    const { isRunLockHeld, advisoryLockIds } = await import("./run-registry");
    expect(advisoryLockIds(RUN_LOCK_KEY)).toEqual({ classid: 0, objid: 7311001 });
    expect(advisoryLockIds(-1)).toEqual({ classid: 0xffffffff, objid: 0xffffffff });
    expect(await Promise.all([isRunLockHeld(), isRunLockHeld()])).toEqual([false, false]);
    expect(fakePgStats.tryLocks).toBe(0);

    const other = await holdLockElsewhere();
    const triesBefore = fakePgStats.tryLocks;
    expect(await Promise.all([isRunLockHeld(), isRunLockHeld()])).toEqual([true, true]);
    expect(fakePgStats.tryLocks).toBe(triesBefore);
    await other.end();
  });
});

describe("isRunLockHeld (web copy) — scoped to the current database", () => {
  it("same key held in a DIFFERENT database → not held; start route is not blocked", async () => {
    const otherDb = new fakePgModule.Client({ connectionString: "postgres://fake/some_other_db" });
    await otherDb.connect();
    await otherDb.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    const { isRunLockHeld, getActiveRun } = await import("./run-registry");

    expect(await isRunLockHeld()).toBe(false);
    expect(await getActiveRun()).toEqual({ active: false });
    const { POST } = await import("../app/api/workflow/start/route");
    const res = (await POST(new Request("http://localhost/api/workflow/start", { method: "POST" }))) as unknown as { status: number };
    expect(res.status).toBe(202);
    await otherDb.end();
  });

  it("same key held in the SAME database → held", async () => {
    const other = await holdLockElsewhere(); // same database as the web pool
    const { isRunLockHeld } = await import("./run-registry");
    expect(await isRunLockHeld()).toBe(true);
    await other.end();
  });
});

describe("getActiveRun", () => {
  it("lock held + lock file → active with the lock file's cycle", async () => {
    const other = await holdLockElsewhere();
    writeLockFile({ cycleId: "c-file", pid: DEAD_PID, startedAt: "2026-12-02T10:00:00.000Z" });
    const { getActiveRun } = await import("./run-registry");
    expect(await getActiveRun()).toMatchObject({ active: true, cycleId: "c-file", startedAt: "2026-12-02T10:00:00.000Z" });
    await other.end();
  });

  it("lock held + no lock file (e.g. CLI run) → active with the newest open cycle", async () => {
    const other = await holdLockElsewhere();
    state.openCycles = [{ id: "c-db", startedAt: new Date("2026-12-02T09:00:00.000Z") }];
    const { getActiveRun } = await import("./run-registry");
    expect(await getActiveRun()).toMatchObject({ active: true, cycleId: "c-db", startedAt: "2026-12-02T09:00:00.000Z" });
    await other.end();
  });

  it("lock held + no lock file + no open cycle → active with a placeholder id", async () => {
    const other = await holdLockElsewhere();
    const { getActiveRun, UNKNOWN_CYCLE_ID } = await import("./run-registry");
    expect(await getActiveRun()).toMatchObject({ active: true, cycleId: UNKNOWN_CYCLE_ID });
    await other.end();
  });

  it("lock free + lock file + dead pid → stalled", async () => {
    writeLockFile({ cycleId: "c-stalled", pid: DEAD_PID, startedAt: "2026-12-02T10:00:00.000Z" });
    const { getActiveRun } = await import("./run-registry");
    expect(await getActiveRun()).toMatchObject({ active: "stalled", cycleId: "c-stalled" });
  });

  it("lock free + lock file + live pid → active (spawn window before the child takes the lock)", async () => {
    writeLockFile({ cycleId: "c-spawning", pid: process.pid, startedAt: "2026-12-02T10:00:00.000Z" });
    const { getActiveRun } = await import("./run-registry");
    expect(await getActiveRun()).toMatchObject({ active: true, cycleId: "c-spawning" });
  });

  it("lock free + no lock file → not active", async () => {
    const { getActiveRun } = await import("./run-registry");
    expect(await getActiveRun()).toEqual({ active: false });
  });
});

describe("POST /api/workflow/start", () => {
  it("409 already_running when the advisory lock is held — no cycle row, no spawn", async () => {
    const other = await holdLockElsewhere();
    state.openCycles = [{ id: "c-running", startedAt: new Date("2026-12-02T09:00:00.000Z") }];
    const { POST } = await import("../app/api/workflow/start/route");

    const res = (await POST(new Request("http://localhost/api/workflow/start", { method: "POST" }))) as unknown as {
      status: number;
      body: { error: string; cycleId: string };
    };

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "already_running", cycleId: "c-running" });
    expect(state.inserted).toBe(0);
    expect(spawnOrchestrator).not.toHaveBeenCalled();
    await other.end();
  });

  it("starts (202) when the lock is free and nothing is running", async () => {
    const { POST } = await import("../app/api/workflow/start/route");
    const res = (await POST(new Request("http://localhost/api/workflow/start", { method: "POST" }))) as unknown as { status: number };
    expect(res.status).toBe(202);
    expect(state.inserted).toBe(1);
    expect(spawnOrchestrator).toHaveBeenCalledTimes(1);
  });
});
