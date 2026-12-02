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

const CYCLES_TABLE = { __name: "iteration_cycles", id: "id", epicKey: "epicKey", endedAt: "endedAt" };
vi.mock("../db/schema.js", () => ({
  tickets: { __name: "tickets", id: "id", status: "status", cycleId: "cycleId" },
  issues: { __name: "issues", id: "id" },
  iterationCycles: CYCLES_TABLE,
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
  GitNotCleanError: class GitNotCleanError extends Error {},
  GitNotSyncedError: class GitNotSyncedError extends Error {},
}));
vi.mock("../triage/triage-from-reports.js", () => ({ triageFromReports: vi.fn() }));
vi.mock("../development/developer-agent.js", () => ({ fixTicketOnBranch: vi.fn(), fixBuildErrors: vi.fn(), recordFixAttempts: vi.fn() }));
vi.mock("../review/reviewer-agent.js", () => ({ reviewBranch: vi.fn() }));
vi.mock("../deploy/deploy-agent.js", () => ({ deployBranch: vi.fn() }));
vi.mock("../release/release-agent.js", () => ({ runReleaseAgent: vi.fn(), ReleaseError: class ReleaseError extends Error {} }));
const transitionTicket = vi.fn();
const fakeTracker = { ensureEpic: vi.fn(), transitionTicket: (...a: unknown[]) => transitionTicket(...a) };
vi.mock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => fakeTracker }));
vi.mock("../integrations/vcs/factory.js", () => ({ getVcsProvider: () => ({ authenticatedRemoteUrl: () => null }) }));
vi.mock("../integrations/observability.js", () => ({ withSpan: async (_n: string, fn: () => any) => fn(), initObservability: vi.fn() }));
vi.mock("../observability/agent-tracing.js", () => ({ runAgentTrace: async (_n: string, fn: () => any) => fn() }));
vi.mock("../observability/anthropic-tracing.js", () => ({ runIssueResolutionPipeline: async (fn: () => any) => fn() }));
vi.mock("../observability/pipeline-context.js", () => ({ runWithPipelineContext: async (_c: any, fn: () => any) => fn(), setPipelineCycleNumber: vi.fn() }));
vi.mock("../observability/silent-langgraph-tracer.js", () => ({ SilentLangGraphTracer: class SilentLangGraphTracer {} }));
vi.mock("../lib/exec.js", () => ({ run: vi.fn() }));
vi.mock("../lib/mutex.js", () => ({ gitRepoMutex: { acquire: vi.fn() } }));
vi.mock("../lib/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../lib/notify.js", () => ({ notifyUnrecoverableError: vi.fn() }));
vi.mock("../integrations/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../integrations/report-template.js", () => ({ renderPreProcessEmailHtml: vi.fn(), renderPreProcessEmailText: vi.fn() }));
vi.mock("../lib/config.js", () => ({ LABEL_PREFIX_SLUG: "test", LABEL_PREFIX: "TEST", JIRA_BASE_URL: null }));
const closeCycleEpic = vi.fn();
vi.mock("./close-epic.js", () => ({ closeCycleEpic: (...a: unknown[]) => closeCycleEpic(...a) }));

let rows: Record<string, any[]>;
let failDbUpdate = false;
const fakeDb = {
  select: () => ({
    from: (table: any) => ({
      where: (pred?: Pred) => Promise.resolve((rows[table.__name] ?? []).filter((r) => (pred ? pred(r) : true))),
    }),
  }),
  update: (table: any) => ({
    set: (values: any) => ({
      where: (pred: Pred) => {
        if (failDbUpdate) return Promise.reject(new Error("db down"));
        for (const r of (rows[table.__name] ?? []).filter(pred)) Object.assign(r, values);
        return Promise.resolve();
      },
    }),
  }),
};

const FAILURE_COLUMNS = { failedNode: null, errorCategory: null, errorMessage: null, errorRequestId: null, failedAt: null };

function cycleRow(overrides: Record<string, unknown> = {}) {
  return { id: "c1", mode: "full", epicKey: "EP-1", epicClosedAt: null, endedAt: null, ...FAILURE_COLUMNS, ...overrides };
}

function apiError(status: number, message: string, requestID?: string) {
  return Object.assign(new Error(message), { status, requestID });
}

function fakeCompiled(snapshot: { values: Record<string, unknown>; next: string[] }) {
  return {
    invoke: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockResolvedValue(snapshot),
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  failDbUpdate = false;
  const client = await import("../db/client.js");
  Object.assign(client.db, fakeDb);
  rows = { iteration_cycles: [cycleRow()] };
});

describe("withNodeFailureRecording", () => {
  it("node failure writes failed_node/error_category/request id and rethrows", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const err = apiError(401, "invalid x-api-key sk-ant-abcdef123", "req_abc");
    const fn = vi.fn().mockRejectedValue(err);
    const node = withNodeFailureRecording<{ cycleId: string }>("triage", (s) => s.cycleId, fn);

    await expect(node({ cycleId: "c1" })).rejects.toBe(err);

    expect(fn).toHaveBeenCalledTimes(1); // permanent → no retry
    const row = rows.iteration_cycles[0];
    expect(row.failedNode).toBe("triage");
    expect(row.errorCategory).toBe("permanent");
    expect(row.errorRequestId).toBe("req_abc");
    expect(row.failedAt).toBeInstanceOf(Date);
    expect(row.errorMessage).not.toContain("sk-ant-abcdef123");
    expect(row.errorMessage.length).toBeLessThanOrEqual(500);
  });

  it("truncates the recorded error message to 500 chars", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const node = withNodeFailureRecording<{ cycleId: string }>("scan", (s) => s.cycleId, async () => {
      throw new Error("x".repeat(2000));
    });
    await expect(node({ cycleId: "c1" })).rejects.toThrow();
    expect(rows.iteration_cycles[0].errorMessage).toHaveLength(500);
  });

  it("transient error retried then succeeds — no failure recorded", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const fn = vi.fn()
      .mockRejectedValueOnce(apiError(529, "overloaded"))
      .mockResolvedValueOnce({ epicKey: "EP-1" });
    const node = withNodeFailureRecording<{ cycleId: string; epicKey?: string }>("triage", (s) => s.cycleId, fn);

    await expect(node({ cycleId: "c1" })).resolves.toEqual({ epicKey: "EP-1" });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(rows.iteration_cycles[0]).toMatchObject(FAILURE_COLUMNS);
  });

  it("gives up after 3 attempts on a persistent transient error and records it", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const fn = vi.fn().mockRejectedValue(apiError(503, "unavailable", "req_503"));
    const node = withNodeFailureRecording<{ cycleId: string }>("reviewBranch", (s) => s.cycleId, fn);

    await expect(node({ cycleId: "c1" })).rejects.toThrow("unavailable");
    expect(fn).toHaveBeenCalledTimes(3);
    expect(rows.iteration_cycles[0]).toMatchObject({ failedNode: "reviewBranch", errorCategory: "transient", errorRequestId: "req_503" });
  });

  it("does not re-run a non-idempotent node (retry: false) but still records the failure", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const fn = vi.fn().mockRejectedValue(apiError(503, "unavailable"));
    const node = withNodeFailureRecording<{ cycleId: string }>("release", (s) => s.cycleId, fn, { retry: false });

    await expect(node({ cycleId: "c1" })).rejects.toThrow("unavailable");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(rows.iteration_cycles[0]).toMatchObject({ failedNode: "release", errorCategory: "transient" });
  });

  it("a failing DB write never masks the original error", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    failDbUpdate = true;
    const err = apiError(400, "bad request");
    const node = withNodeFailureRecording<{ cycleId: string }>("triage", (s) => s.cycleId, async () => {
      throw err;
    });
    await expect(node({ cycleId: "c1" })).rejects.toBe(err);
    expect(logWarn).toHaveBeenCalled();
  });
});

describe("canResume", () => {
  it("refuses a permanent (401) failure, naming the error and asking to fix the cause", async () => {
    const { canResume } = await import("./resume.js");
    const verdict = canResume(cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401 invalid x-api-key", endedAt: new Date() }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toContain("401 invalid x-api-key");
      expect(verdict.reason).toMatch(/fix the cause/i);
    }
  });

  it("refuses a cycle without a recorded failure", async () => {
    const { canResume } = await import("./resume.js");
    expect(canResume(cycleRow()).ok).toBe(false);
  });

  it("refuses a normally completed cycle", async () => {
    const { canResume } = await import("./resume.js");
    const verdict = canResume(cycleRow({ endedAt: new Date() }));
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toMatch(/completed/i);
  });

  it("allows a transient / rate-limited / bad-output failure", async () => {
    const { canResume } = await import("./resume.js");
    for (const kind of ["transient", "rate_limited", "bad_output"]) {
      expect(canResume(cycleRow({ failedNode: "fixNext", errorCategory: kind, endedAt: new Date() }))).toEqual({ ok: true });
    }
  });
});

describe("resumeCycle", () => {
  const failed = () => cycleRow({
    failedNode: "reviewBranch",
    errorCategory: "transient",
    errorMessage: "overloaded",
    errorRequestId: "req_1",
    failedAt: new Date(),
    endedAt: new Date(),
  });

  it("resumeCycle invokes graph with null input and same thread_id", async () => {
    rows.iteration_cycles = [failed()];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    const { resumeCycle } = await import("./resume.js");

    await resumeCycle("c1", { compileGraph: async () => compiled });

    expect(compiled.getState).toHaveBeenCalledWith({ configurable: { thread_id: "c1" } });
    expect(compiled.invoke).toHaveBeenCalledTimes(1);
    const [input, config] = compiled.invoke.mock.calls[0];
    expect(input).toBeNull();
    expect(config.configurable).toEqual({ thread_id: "c1" });
    expect(config.recursionLimit).toBe(100);
    expect(config.callbacks).toHaveLength(1);
    expect(logInfo.mock.calls.some((c) => String(c[1]).includes("Resuming cycle c1 from failed step reviewBranch"))).toBe(true);
  });

  it("resume clears failure columns and endedAt, and reopens a closed epic", async () => {
    rows.iteration_cycles = [{ ...failed(), epicClosedAt: new Date() }];
    let rowAtInvoke: any;
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    compiled.invoke.mockImplementation(async () => { rowAtInvoke = { ...rows.iteration_cycles[0] }; });
    const { resumeCycle } = await import("./resume.js");

    await resumeCycle("c1", { compileGraph: async () => compiled });

    expect(transitionTicket).toHaveBeenCalledWith("EP-1", "To Do");
    expect(rowAtInvoke).toMatchObject({ ...FAILURE_COLUMNS, endedAt: null, epicClosedAt: null });
  });

  it("a failed epic transition is only warned about and still clears epicClosedAt", async () => {
    rows.iteration_cycles = [{ ...failed(), epicClosedAt: new Date() }];
    transitionTicket.mockRejectedValueOnce(new Error("jira down"));
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    const { resumeCycle } = await import("./resume.js");

    await resumeCycle("c1", { compileGraph: async () => compiled });

    expect(logWarn).toHaveBeenCalled();
    expect(compiled.invoke).toHaveBeenCalled();
  });

  it("does not touch the epic when it was never closed", async () => {
    rows.iteration_cycles = [failed()];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    const { resumeCycle } = await import("./resume.js");
    await resumeCycle("c1", { compileGraph: async () => compiled });
    expect(transitionTicket).not.toHaveBeenCalled();
  });

  it("missing checkpoint falls back to normal run", async () => {
    rows.iteration_cycles = [failed()];
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { resumeCycle } = await import("./resume.js");

    await resumeCycle("c1", { compileGraph: async () => compiled });

    const [input, config] = compiled.invoke.mock.calls[0];
    expect(input).toMatchObject({ cycleId: "c1", mode: "full", cycleNumber: 0, epicKey: null });
    expect(config.configurable).toEqual({ thread_id: "c1" });
    expect(logWarn.mock.calls.some((c) => /no checkpoint/i.test(String(c[1])))).toBe(true);
  });

  it("refuses (throws the reason) without running the graph for a permanent failure", async () => {
    rows.iteration_cycles = [cycleRow({ failedNode: "triage", errorCategory: "permanent", errorMessage: "401 unauthorized" })];
    const compiled = fakeCompiled({ values: {}, next: [] });
    const { resumeCycle } = await import("./resume.js");
    await expect(resumeCycle("c1", { compileGraph: async () => compiled })).rejects.toThrow(/401 unauthorized/);
    expect(compiled.invoke).not.toHaveBeenCalled();
    expect(rows.iteration_cycles[0].failedNode).toBe("triage");
  });

  it("a resumed run that fails again closes the epic naming the newly recorded failed step", async () => {
    rows.iteration_cycles = [failed()];
    const compiled = fakeCompiled({ values: { cycleId: "c1" }, next: ["reviewBranch"] });
    compiled.invoke.mockImplementation(async () => {
      // what the node wrapper records before the error escapes the graph
      Object.assign(rows.iteration_cycles[0], { failedNode: "mergeBranch", errorCategory: "transient" });
      throw new Error("boom");
    });
    const { resumeCycle } = await import("./resume.js");

    await expect(resumeCycle("c1", { compileGraph: async () => compiled })).rejects.toThrow("boom");
    expect(closeCycleEpic).toHaveBeenCalledWith("c1", "failed", expect.objectContaining({ failedNode: "mergeBranch" }));
    expect(rows.iteration_cycles[0].endedAt).toBeInstanceOf(Date);
  });
});
