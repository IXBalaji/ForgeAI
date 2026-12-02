import { describe, expect, it, vi, beforeEach } from "vitest";

// Zero backoff so the node wrapper's real withRetry loop runs instantly.
process.env.NODE_RETRY_DELAY_MS = "0";

vi.mock("dotenv/config", () => ({}));
vi.mock("@langchain/langgraph", () => {
  const Annotation = Object.assign((config: any) => config, { Root: (config: any) => config });
  return {
    StateGraph: class {
      addNode() { return this; }
      addEdge() { return this; }
      addConditionalEdges() { return this; }
      compile() { return { invoke: vi.fn(), getState: vi.fn() }; }
    },
    Annotation,
    START: "START",
    END: "END",
  };
});
vi.mock("@langchain/langgraph-checkpoint-postgres", () => ({
  PostgresSaver: { fromConnString: () => ({ setup: vi.fn() }) },
}));
vi.mock("../db/client.js", () => ({ db: {} }));
vi.mock("pg", async () => (await import("../test-support/fake-pg.js")).fakePgModule);
process.env.DATABASE_URL ??= "postgres://fake/fake";

vi.mock("../db/schema.js", () => ({
  tickets: { __name: "tickets", id: "id", status: "status", cycleId: "cycleId" },
  issues: { __name: "issues", id: "id" },
  iterationCycles: {
    __name: "iteration_cycles",
    id: "id",
    epicKey: "epicKey",
    endedAt: "endedAt",
    mode: "mode",
    startedAt: "startedAt",
    failedNode: "failedNode",
  },
  fixAttempts: { __name: "fix_attempts", id: "id" },
  reportsGenerated: { __name: "reports_generated", cycleId: "cycleId", type: "type" },
}));

type Pred = (row: any) => boolean;
vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  isNull: (col: string): Pred => (row) => row[col] === null || row[col] === undefined,
  inArray: (col: string, vals: unknown[]): Pred => (row) => vals.includes(row[col]),
  notInArray: (col: string, vals: unknown[]): Pred => (row) => !vals.includes(row[col]),
  and: (...preds: Array<Pred | undefined>): Pred => (row) => preds.every((p) => !p || p(row)),
  desc: (col: string) => ({ desc: col }),
}));
const logInfo = vi.fn();
const logWarn = vi.fn();
vi.mock("../lib/logger.js", () => ({
  logger: { info: (...a: unknown[]) => logInfo(...a), warn: (...a: unknown[]) => logWarn(...a), error: vi.fn() },
  runWithCycleLogger: async (_id: string, fn: () => any) => fn(),
}));
vi.mock("../lib/preflight.js", () => ({ validateConfig: vi.fn(), ConfigError: class ConfigError extends Error {} }));
vi.mock("../lib/repo-config.js", () => ({
  assertTargetRepoConfigured: vi.fn(),
  ensureFreshQaBase: vi.fn(),
  assertRepoReadyForCycle: vi.fn(),
}));
vi.mock("../triage/triage-from-reports.js", () => ({ triageFromReports: vi.fn() }));
vi.mock("../development/developer-agent.js", () => ({ fixTicketOnBranch: vi.fn(), fixBuildErrors: vi.fn(), recordFixAttempts: vi.fn() }));
vi.mock("../review/reviewer-agent.js", () => ({ reviewBranch: vi.fn() }));
vi.mock("../deploy/deploy-agent.js", () => ({ deployBranch: vi.fn() }));
vi.mock("../release/release-agent.js", () => ({ runReleaseAgent: vi.fn() }));
const fakeTracker = { ensureEpic: vi.fn(), createTicket: vi.fn(), transitionTicket: vi.fn(), closeEpic: vi.fn() };
vi.mock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => fakeTracker }));
vi.mock("../integrations/vcs/factory.js", () => ({ getVcsProvider: () => ({ authenticatedRemoteUrl: () => null }) }));
vi.mock("../integrations/observability.js", () => ({ withSpan: async (_n: string, fn: () => any) => fn(), initObservability: vi.fn() }));
vi.mock("../observability/agent-tracing.js", () => ({ runAgentTrace: async (_n: string, fn: () => any) => fn() }));
vi.mock("../observability/anthropic-tracing.js", () => ({ runIssueResolutionPipeline: async (fn: () => any) => fn() }));
vi.mock("../observability/pipeline-context.js", () => ({ runWithPipelineContext: async (_c: any, fn: () => any) => fn(), setPipelineCycleNumber: vi.fn() }));
vi.mock("../observability/silent-langgraph-tracer.js", () => ({ SilentLangGraphTracer: class SilentLangGraphTracer {} }));
vi.mock("../lib/exec.js", () => ({ run: vi.fn() }));
vi.mock("../lib/mutex.js", () => ({ gitRepoMutex: { acquire: vi.fn() } }));
const logAudit = vi.fn();
vi.mock("../lib/audit-log.js", () => ({ logAudit: (...a: unknown[]) => logAudit(...a) }));
vi.mock("../lib/notify.js", () => ({ notifyUnrecoverableError: vi.fn() }));
vi.mock("../integrations/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../integrations/report-template.js", () => ({ renderPreProcessEmailHtml: vi.fn(), renderPreProcessEmailText: vi.fn() }));
vi.mock("../lib/config.js", () => ({ LABEL_PREFIX_SLUG: "test", LABEL_PREFIX: "TEST", JIRA_BASE_URL: null }));
const closeCycleEpic = vi.fn();
vi.mock("./close-epic.js", () => ({ closeCycleEpic: (...a: unknown[]) => closeCycleEpic(...a) }));

let rows: Record<string, any[]>;
let inserted: any[];

function query(table: any, pred?: Pred) {
  let result = (rows[table.__name] ?? []).filter((r) => (pred ? pred(r) : true));
  const chain: any = Promise.resolve(result);
  chain.orderBy = (o: { desc: string }) => {
    result = [...result].sort((a, b) => b[o.desc].getTime() - a[o.desc].getTime());
    const sorted: any = Promise.resolve(result);
    sorted.limit = (n: number) => Promise.resolve(result.slice(0, n));
    return sorted;
  };
  return chain;
}

const fakeDb = {
  select: () => ({ from: (table: any) => ({ where: (pred?: Pred) => query(table, pred) }) }),
  update: (table: any) => ({
    set: (values: any) => ({
      where: (pred: Pred) => {
        for (const r of (rows[table.__name] ?? []).filter(pred)) Object.assign(r, values);
        return Promise.resolve();
      },
    }),
  }),
  insert: (table: any) => ({
    values: (v: any) => ({
      returning: async () => {
        const row = cycleRow({ id: `new-${inserted.length + 1}`, startedAt: new Date(), ...v });
        inserted.push(row);
        rows[table.__name].push(row);
        return [row];
      },
    }),
  }),
};

const FAILURE_COLUMNS = { failedNode: null, errorCategory: null, errorMessage: null, errorRequestId: null, failedAt: null };

function cycleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    mode: "full",
    epicKey: "EP-1",
    epicClosedAt: null,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    endedAt: null,
    lockAcquiredAt: null,
    ...FAILURE_COLUMNS,
    ...overrides,
  };
}

function ticket(id: string, status: string, cycleId = "c1") {
  return { id, status, cycleId, jiraKey: `AB-${id}` };
}

/** 5 tickets: 2 done, 3 open. */
function fiveTickets(cycleId = "c1") {
  return [
    ticket("t1", "done", cycleId),
    ticket("t2", "done", cycleId),
    ticket("t3", "open", cycleId),
    ticket("t4", "open", cycleId),
    ticket("t5", "open", cycleId),
  ];
}

function fakeCompiled(snapshot: { values: Record<string, unknown>; next: string[] }) {
  return {
    invoke: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockResolvedValue(snapshot),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  (await import("../test-support/fake-pg.js")).resetFakePg();
  const client = await import("../db/client.js");
  Object.assign(client.db, fakeDb);
  inserted = [];
  rows = { iteration_cycles: [], tickets: [] };
});

describe("findIncompleteCycle", () => {
  it("returns an unended full-mode cycle with work (the process died, lock free)", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect((await findIncompleteCycle())?.id).toBe("c1");
  });

  it("returns a failed (ended) full-mode cycle", async () => {
    rows.iteration_cycles = [cycleRow({ failedNode: "fixNext", errorCategory: "transient", endedAt: new Date("2026-12-01T11:00:00Z") })];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect((await findIncompleteCycle())?.id).toBe("c1");
  });

  it("completed previous cycle → null (an older failed cycle is superseded)", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "old-failed", startedAt: new Date("2026-11-01"), failedNode: "triage", errorCategory: "transient", endedAt: new Date("2026-11-01") }),
      cycleRow({ id: "done", startedAt: new Date("2026-12-01"), endedAt: new Date("2026-12-01T12:00:00Z") }),
    ];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect(await findIncompleteCycle()).toBeNull();
  });

  it("returns the LATEST incomplete full-mode cycle", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "older", startedAt: new Date("2026-11-01"), failedNode: "triage", errorCategory: "transient", endedAt: new Date("2026-11-01") }),
      cycleRow({ id: "newer", startedAt: new Date("2026-12-01"), failedNode: "fixNext", errorCategory: "transient", endedAt: new Date("2026-12-01") }),
    ];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect((await findIncompleteCycle())?.id).toBe("newer");
  });

  it("ghost row (unended, no epic, no tickets, no failure) is closed, not continued — an older incomplete cycle behind it is found", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "real", startedAt: new Date("2026-12-01T08:00:00Z") }),
      cycleRow({ id: "ghost", epicKey: null, startedAt: new Date("2026-12-01T09:00:00Z") }),
    ];
    rows.tickets = fiveTickets("real");
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");

    const found = await findIncompleteCycle();

    expect(found?.id).toBe("real");
    const ghost = rows.iteration_cycles.find((r) => r.id === "ghost");
    expect(ghost.endedAt).toBeInstanceOf(Date);
    expect(ghost.failedNode).toBeNull();
    expect(logInfo.mock.calls.some((c) => /ghost/i.test(String(c[1])) && String(c[1]).includes("ghost"))).toBe(true);
    expect(rows.iteration_cycles.find((r) => r.id === "real").endedAt).toBeNull();
  });

  it("only a ghost row → it is closed and nothing is returned", async () => {
    rows.iteration_cycles = [cycleRow({ id: "ghost", epicKey: null })];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect(await findIncompleteCycle()).toBeNull();
    expect(rows.iteration_cycles[0].endedAt).toBeInstanceOf(Date);
  });

  it("unended scan/triage-mode rows are closed (nothing to continue) and never returned", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "scan-1", mode: "scan", epicKey: null }),
      cycleRow({ id: "triage-1", mode: "triage", epicKey: "EP-T" }),
    ];
    rows.tickets = [ticket("tt", "open", "triage-1")];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect(await findIncompleteCycle()).toBeNull();
    expect(rows.iteration_cycles.every((r) => r.endedAt instanceof Date)).toBe(true);
  });

  it("an abandoned cycle is never returned", async () => {
    rows.iteration_cycles = [cycleRow({ failedNode: "fixNext", errorCategory: "abandoned", endedAt: new Date() })];
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect(await findIncompleteCycle()).toBeNull();
  });

  it("an older unended cycle superseded by a newer one is ended and recorded as stalled (failed), not completed", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "old", startedAt: new Date("2026-12-01T08:00:00Z") }),
      cycleRow({ id: "new", startedAt: new Date("2026-12-01T09:00:00Z") }),
    ];
    const { findIncompleteCycle, deriveCycleState } = await import("./incomplete-cycle.js");

    expect((await findIncompleteCycle())?.id).toBe("new");

    const old = rows.iteration_cycles.find((r) => r.id === "old");
    expect(old).toMatchObject({ failedNode: "process_stalled", errorCategory: "transient" });
    expect(old.endedAt).toBeInstanceOf(Date);
    expect(deriveCycleState(old)).toBe("failed");
    expect(rows.iteration_cycles.find((r) => r.id === "new").endedAt).toBeNull();
  });

  it("excludeCycleId skips (and never closes) the caller's own pre-inserted row", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "old", startedAt: new Date("2026-12-01T08:00:00Z") }),
      cycleRow({ id: "mine", epicKey: null, startedAt: new Date("2026-12-01T09:00:00Z") }),
    ];
    rows.tickets = fiveTickets("old");
    const { findIncompleteCycle } = await import("./incomplete-cycle.js");
    expect((await findIncompleteCycle({ excludeCycleId: "mine" }))?.id).toBe("old");
    expect(rows.iteration_cycles.find((r) => r.id === "mine").endedAt).toBeNull();
  });
});

describe("abandonCycle", () => {
  it("closes the epic as abandoned, sets endedAt, audits cycle.abandoned, leaves tickets untouched; idempotent", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    const before = JSON.stringify(rows.tickets);
    const { abandonCycle } = await import("./incomplete-cycle.js");

    await abandonCycle("c1");

    expect(closeCycleEpic).toHaveBeenCalledWith("c1", "abandoned");
    expect(rows.iteration_cycles[0].endedAt).toBeInstanceOf(Date);
    expect(rows.iteration_cycles[0].errorCategory).toBe("abandoned");
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ cycleId: "c1", action: "cycle.abandoned", status: "success" }));
    expect(JSON.stringify(rows.tickets)).toBe(before);

    await abandonCycle("c1");
    expect(closeCycleEpic).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledTimes(1);
  });
});

describe("runOrchestratorCycle with an incomplete previous cycle", () => {
  it("new run with an incomplete cycle (5 tickets: 2 done, 3 open) continues that cycle id and creates no new Epic/tickets", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["fixNext"] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled });

    expect(inserted).toHaveLength(0);
    expect(rows.iteration_cycles).toHaveLength(1);
    expect(fakeTracker.ensureEpic).not.toHaveBeenCalled();
    expect(fakeTracker.createTicket).not.toHaveBeenCalled();
    expect(rows.tickets).toHaveLength(5);
    expect(compiled.invoke).toHaveBeenCalledTimes(1);
    const [input, config] = compiled.invoke.mock.calls[0];
    expect(input).toBeNull(); // continues the checkpointed thread
    expect(config.configurable).toEqual({ thread_id: "c1" });
  });

  it("stalled run is recorded as failed (process_stalled, transient) with endedAt null — not ended — before it is continued", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    let rowAtCheckpointCheck: any;
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["fixNext"] });
    compiled.getState.mockImplementation(async () => {
      rowAtCheckpointCheck = { ...rows.iteration_cycles[0] };
      return { values: { cycleId: "c1" }, next: ["fixNext"] };
    });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled });

    expect(rowAtCheckpointCheck).toMatchObject({ failedNode: "process_stalled", errorCategory: "transient", endedAt: null });
    expect(rowAtCheckpointCheck.failedAt).toBeInstanceOf(Date);
  });

  it("a failed (transient) previous cycle is resumed from its failed step", async () => {
    rows.iteration_cycles = [cycleRow({ failedNode: "reviewBranch", errorCategory: "transient", failedAt: new Date(Date.now() - 60_000), endedAt: new Date(Date.now() - 60_000) })];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled });

    expect(inserted).toHaveLength(0);
    expect(compiled.invoke.mock.calls[0][0]).toBeNull();
    expect(logInfo.mock.calls.some((c) => String(c[1]).includes("Resuming cycle c1 from failed step reviewBranch"))).toBe(true);
  });

  it("permanent failure blocks: no new cycle, nothing run, message says fix + --force or --fresh", async () => {
    const failedAt = new Date("2026-12-01T11:00:00Z");
    rows.iteration_cycles = [cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401 invalid x-api-key", failedAt, endedAt: failedAt })];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["triage"] });
    const { runOrchestratorCycle } = await import("./graph.js");
    const { IncompleteCycleBlockedError } = await import("./incomplete-cycle.js");

    const err = await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled }).catch((e) => e);

    expect(err).toBeInstanceOf(IncompleteCycleBlockedError);
    expect(err.cycleId).toBe("c1");
    expect(err.message).toContain("401 invalid x-api-key");
    expect(err.message).toContain("--force");
    expect(err.message).toContain("--fresh");
    expect(inserted).toHaveLength(0);
    expect(compiled.invoke).not.toHaveBeenCalled();
    expect(rows.iteration_cycles[0]).toMatchObject({ failedNode: "triage", errorCategory: "permanent", endedAt: failedAt });
    expect(closeCycleEpic).not.toHaveBeenCalled();
  });

  it("permanent failure with force → resumed", async () => {
    const failedAt = new Date("2026-12-01T11:00:00Z");
    rows.iteration_cycles = [cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401", failedAt, endedAt: failedAt })];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["triage"] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { force: true, compileGraph: async () => compiled });

    expect(inserted).toHaveLength(0);
    expect(compiled.invoke).toHaveBeenCalledTimes(1);
  });

  it("startFresh abandons the old cycle (epic closed 'abandoned', endedAt set, tickets untouched) and creates a new cycle", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    const ticketsBefore = JSON.stringify(rows.tickets);
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { startFresh: true, compileGraph: async () => compiled });

    expect(closeCycleEpic).toHaveBeenCalledWith("c1", "abandoned");
    const old = rows.iteration_cycles.find((r) => r.id === "c1");
    expect(old.endedAt).toBeInstanceOf(Date);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ cycleId: "c1", action: "cycle.abandoned" }));
    expect(JSON.stringify(rows.tickets)).toBe(ticketsBefore);
    expect(inserted).toHaveLength(1);
    const [input, config] = compiled.invoke.mock.calls[0];
    expect(input).toMatchObject({ cycleId: "new-1", mode: "full" });
    expect(config.configurable).toEqual({ thread_id: "new-1" });
  });

  it("startFresh with a pre-inserted row (web --cycle-id --fresh) abandons the incomplete cycle and runs the given row", async () => {
    rows.iteration_cycles = [
      cycleRow({ id: "old", startedAt: new Date("2026-12-01T08:00:00Z") }),
      cycleRow({ id: "web-new", epicKey: null, startedAt: new Date("2026-12-01T09:00:00Z") }),
    ];
    rows.tickets = fiveTickets("old");
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle("web-new", "full", { startFresh: true, compileGraph: async () => compiled });

    expect(closeCycleEpic).toHaveBeenCalledWith("old", "abandoned");
    expect(inserted).toHaveLength(0);
    expect(compiled.invoke.mock.calls[0][1].configurable).toEqual({ thread_id: "web-new" });
  });

  it("completed previous cycle → new cycle created normally", async () => {
    rows.iteration_cycles = [cycleRow({ endedAt: new Date("2026-12-01T12:00:00Z") })];
    rows.tickets = fiveTickets().map((t) => ({ ...t, status: "done" }));
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled });

    expect(inserted).toHaveLength(1);
    expect(compiled.getState).not.toHaveBeenCalled();
    expect(compiled.invoke.mock.calls[0][0]).toMatchObject({ cycleId: "new-1" });
    expect(closeCycleEpic).not.toHaveBeenCalledWith("c1", "abandoned");
  });

  it("ghost previous row → closed, new cycle created (not continued)", async () => {
    rows.iteration_cycles = [cycleRow({ id: "ghost", epicKey: null })];
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "full", { compileGraph: async () => compiled });

    expect(rows.iteration_cycles.find((r) => r.id === "ghost").endedAt).toBeInstanceOf(Date);
    expect(inserted).toHaveLength(1);
    expect(compiled.invoke.mock.calls[0][0]).toMatchObject({ cycleId: "new-1" });
  });

  it("scan mode never continues an incomplete full cycle", async () => {
    rows.iteration_cycles = [cycleRow()];
    rows.tickets = fiveTickets();
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { runOrchestratorCycle } = await import("./graph.js");

    await runOrchestratorCycle(undefined, "scan", { compileGraph: async () => compiled });

    expect(inserted).toHaveLength(1);
    expect(rows.iteration_cycles[0]).toMatchObject({ endedAt: null, failedNode: null });
  });

  it("the run lock is taken before cycles are inspected (a blocked start changes nothing)", async () => {
    // The ghost row would be closed if cycles were inspected before the lock.
    rows.iteration_cycles = [cycleRow(), cycleRow({ id: "ghost", epicKey: null, startedAt: new Date("2026-12-01T11:00:00Z") })];
    rows.tickets = fiveTickets();
    const { fakePgModule } = await import("../test-support/fake-pg.js");
    const { RUN_LOCK_KEY, RunLockError } = await import("../lib/run-lock.js");
    const other = new fakePgModule.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    await other.query("select pg_try_advisory_lock($1) as locked", [RUN_LOCK_KEY]);
    const { runOrchestratorCycle } = await import("./graph.js");

    await expect(runOrchestratorCycle(undefined, "full")).rejects.toBeInstanceOf(RunLockError);
    expect(rows.iteration_cycles[0]).toMatchObject({ endedAt: null, failedNode: null });
    expect(rows.iteration_cycles[1].endedAt).toBeNull();
    await other.end();
  });
});

describe("canResume (abandoned)", () => {
  it("refuses an abandoned cycle even with force", async () => {
    const { canResume } = await import("./resume.js");
    const verdict = canResume({ id: "c1", failedNode: "fixNext", errorCategory: "abandoned", errorMessage: null, endedAt: new Date() }, { force: true });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toMatch(/abandoned/);
  });
});
