import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/workflow/start — incomplete cycles are continued, not duplicated.
 * In-memory fakes only: no database, no spawned process, no lock file.
 */

type Pred = (row: any) => boolean;

const state = vi.hoisted(() => ({
  rows: { iteration_cycles: [] as any[], tickets: [] as any[] } as Record<string, any[]>,
  inserted: [] as any[],
  activeRun: { active: false } as any,
}));

vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  isNull: (col: string): Pred => (row) => row[col] === null || row[col] === undefined,
  inArray: (col: string, vals: unknown[]): Pred => (row) => vals.includes(row[col]),
  and: (...preds: Pred[]): Pred => (row) => preds.every((p) => !p || p(row)),
  desc: (col: string) => ({ desc: col }),
}));

vi.mock("./schema", () => ({
  iterationCycles: {
    __name: "iteration_cycles",
    id: "id",
    endedAt: "endedAt",
    mode: "mode",
    startedAt: "startedAt",
    failedNode: "failedNode",
  },
  tickets: { __name: "tickets", id: "id", cycleId: "cycleId" },
}));

vi.mock("./db", () => {
  const query = (table: any, pred?: Pred) => {
    let result = (state.rows[table.__name] ?? []).filter((r: any) => (pred ? pred(r) : true));
    const chain: any = {
      orderBy: (o: { desc: string }) => {
        result = [...result].sort((a: any, b: any) => b[o.desc].getTime() - a[o.desc].getTime());
        return chain;
      },
      limit: async (n: number) => result.slice(0, n),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej),
    };
    return chain;
  };
  const db = {
    select: () => ({ from: (table: any) => ({ where: (pred?: Pred) => query(table, pred) }) }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: async (pred: Pred) => {
          for (const r of (state.rows[table.__name] ?? []).filter(pred)) Object.assign(r, values);
        },
      }),
    }),
    insert: (table: any) => ({
      values: (v: any) => ({
        returning: async () => {
          const row = { id: `new-${state.inserted.length + 1}`, startedAt: new Date(), endedAt: null, epicKey: null, failedNode: null, errorCategory: null, ...v };
          state.inserted.push(row);
          state.rows[table.__name].push(row);
          return [row];
        },
      }),
    }),
  };
  return { db, requireDb: () => db, getPgPool: () => null };
});

const clearActiveRun = vi.fn(async () => {});
vi.mock("./run-registry", () => ({
  getActiveRun: async () => state.activeRun,
  clearActiveRun: (...a: unknown[]) => clearActiveRun(...(a as [])),
  registerActiveRun: vi.fn(),
  getLogFilePath: (id: string) => `/tmp/${id}.log`,
}));
vi.mock("./diagnostics", () => ({ evaluateStartGate: async () => ({ allowed: true, failures: [] }) }));
const spawnOrchestrator = vi.fn(async (..._a: unknown[]) => 4242);
vi.mock("./process-runner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./process-runner")>();
  return {
    orchestratorArgs: actual.orchestratorArgs,
    spawnOrchestrator: (...a: unknown[]) => spawnOrchestrator(...a),
    spawnTestCommand: vi.fn(),
  };
});
vi.mock("next/server", () => ({
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, body }) },
}));

function cycleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    mode: "full",
    epicKey: "EP-1",
    startedAt: new Date("2026-12-01T10:00:00Z"),
    endedAt: null,
    failedNode: null,
    errorCategory: null,
    errorMessage: null,
    errorRequestId: null,
    failedAt: null,
    ...overrides,
  };
}

function fiveTickets(cycleId = "c1") {
  return ["done", "done", "open", "open", "open"].map((status, i) => ({ id: `t${i}`, status, cycleId }));
}

async function start(body?: unknown) {
  const { POST } = await import("../app/api/workflow/start/route");
  const init: RequestInit = { method: "POST" };
  if (body !== undefined) init.body = JSON.stringify(body);
  return (await POST(new Request("http://localhost/api/workflow/start", init))) as unknown as { status: number; body: any };
}

beforeEach(() => {
  state.rows = { iteration_cycles: [], tickets: [] };
  state.inserted = [];
  state.activeRun = { active: false };
  spawnOrchestrator.mockClear();
  clearActiveRun.mockClear();
});

describe("POST /api/workflow/start — incomplete previous cycle", () => {
  it("continues a stalled cycle: no new row, resume spawned for that id, recorded as failed (process_stalled) with endedAt null", async () => {
    state.rows.iteration_cycles = [cycleRow()];
    state.rows.tickets = fiveTickets();

    const res = await start({ mode: "full" });

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ cycleId: "c1", pid: 4242, continuedFromCycleId: "c1" });
    expect(state.inserted).toHaveLength(0);
    expect(spawnOrchestrator).toHaveBeenCalledWith("c1", "full", { resume: { force: false } });
    expect(state.rows.iteration_cycles[0]).toMatchObject({ failedNode: "process_stalled", errorCategory: "transient", endedAt: null });
    expect(state.rows.iteration_cycles[0].failedAt).toBeInstanceOf(Date);
  });

  it("stalled lock-file run: lock file cleared, the cycle is NOT marked ended, it is continued", async () => {
    state.activeRun = { active: "stalled", cycleId: "c1", pid: 1, startedAt: "2026-12-01T10:00:00.000Z" };
    state.rows.iteration_cycles = [cycleRow()];
    state.rows.tickets = fiveTickets();

    const res = await start();

    expect(clearActiveRun).toHaveBeenCalledWith("c1");
    expect(res.status).toBe(202);
    expect(res.body.continuedFromCycleId).toBe("c1");
    expect(state.rows.iteration_cycles[0].endedAt).toBeNull();
  });

  it("continues a failed (transient) cycle without rewriting its failure record", async () => {
    const failedAt = new Date("2026-12-01T11:00:00Z");
    state.rows.iteration_cycles = [cycleRow({ failedNode: "reviewBranch", errorCategory: "transient", failedAt, endedAt: failedAt })];

    const res = await start({ mode: "full" });

    expect(res.status).toBe(202);
    expect(res.body.continuedFromCycleId).toBe("c1");
    expect(state.rows.iteration_cycles[0]).toMatchObject({ failedNode: "reviewBranch", failedAt });
  });

  it("409 incomplete_cycle_blocked for a permanent failure — no row, no spawn, nothing written", async () => {
    const failedAt = new Date("2026-12-01T11:00:00Z");
    state.rows.iteration_cycles = [cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401 invalid x-api-key", failedAt, endedAt: failedAt })];
    const before = JSON.stringify(state.rows);

    const res = await start({ mode: "full" });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: "incomplete_cycle_blocked", cycleId: "c1" });
    expect(res.body.reason).toContain("401 invalid x-api-key");
    expect(res.body.reason).toMatch(/fix the cause/i);
    expect(spawnOrchestrator).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(0);
    expect(JSON.stringify(state.rows)).toBe(before);
  });

  it("permanent failure with force → continued with --force", async () => {
    const failedAt = new Date("2026-12-01T11:00:00Z");
    state.rows.iteration_cycles = [cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401", failedAt, endedAt: failedAt })];

    const res = await start({ mode: "full", force: true });

    expect(res.status).toBe(202);
    expect(spawnOrchestrator).toHaveBeenCalledWith("c1", "full", { resume: { force: true } });
  });

  it("startFresh → new row inserted, child spawned with --fresh (it abandons the old cycle); web leaves the old row alone", async () => {
    state.rows.iteration_cycles = [cycleRow()];
    state.rows.tickets = fiveTickets();

    const res = await start({ mode: "full", startFresh: true });

    expect(res.status).toBe(202);
    expect(state.inserted).toHaveLength(1);
    expect(res.body.cycleId).toBe("new-1");
    expect(res.body.continuedFromCycleId).toBeUndefined();
    expect(spawnOrchestrator).toHaveBeenCalledWith("new-1", "full", { fresh: true });
    expect(state.rows.iteration_cycles[0]).toMatchObject({ id: "c1", endedAt: null, failedNode: null });
  });

  it("completed previous cycle → new cycle created normally", async () => {
    state.rows.iteration_cycles = [cycleRow({ endedAt: new Date("2026-12-01T12:00:00Z") })];

    const res = await start({ mode: "full" });

    expect(res.status).toBe(202);
    expect(state.inserted).toHaveLength(1);
    expect(spawnOrchestrator).toHaveBeenCalledWith("new-1", "full", {});
  });

  it("ghost row is closed, not continued; a new cycle is created", async () => {
    state.rows.iteration_cycles = [cycleRow({ id: "ghost", epicKey: null })];

    const res = await start({ mode: "full" });

    expect(res.status).toBe(202);
    expect(state.rows.iteration_cycles.find((r) => r.id === "ghost").endedAt).toBeInstanceOf(Date);
    expect(state.inserted).toHaveLength(1);
  });

  it("scan mode does not continue an incomplete full cycle (left incomplete) and starts a scan", async () => {
    state.rows.iteration_cycles = [cycleRow()];
    state.rows.tickets = fiveTickets();

    const res = await start({ mode: "scan" });

    expect(res.status).toBe(202);
    expect(state.inserted).toHaveLength(1);
    expect(spawnOrchestrator).toHaveBeenCalledWith("new-1", "scan", {});
    expect(state.rows.iteration_cycles[0]).toMatchObject({ id: "c1", endedAt: null, failedNode: null });
  });

  it("409 already_running when a run is live — nothing inspected or written", async () => {
    state.activeRun = { active: true, cycleId: "c-run", pid: 1, startedAt: "x" };
    state.rows.iteration_cycles = [cycleRow({ id: "ghost", epicKey: null })];

    const res = await start();

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("already_running");
    expect(state.rows.iteration_cycles[0].endedAt).toBeNull();
  });
});

describe("orchestratorArgs", () => {
  it("builds orchestrate / --fresh / resume [--force] argv", async () => {
    const { orchestratorArgs } = await import("./process-runner");
    expect(orchestratorArgs("n1", "full")).toEqual(["orchestrate", "--cycle-id", "n1", "--mode", "full"]);
    expect(orchestratorArgs("n1", "full", { fresh: true })).toEqual(["orchestrate", "--cycle-id", "n1", "--mode", "full", "--fresh"]);
    expect(orchestratorArgs("c1", "full", { resume: { force: false } })).toEqual(["resume", "c1"]);
    expect(orchestratorArgs("c1", "full", { resume: { force: true } })).toEqual(["resume", "c1", "--force"]);
  });
});
