/**
 * The user's scenario: a cycle had 5 tickets, 2 were fixed (done), then the
 * run errored mid-batch. Continuing that cycle must work only its unresolved
 * tickets — recover the committed-but-unverified one on its branch, put the
 * never-committed ones back in the queue and claim them — and must not touch
 * the done tickets, another cycle's tickets, or create any Epic/ticket.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("@langchain/langgraph", () => {
  const Annotation = Object.assign((config: any) => config, { Root: (config: any) => config });
  return {
    StateGraph: class {
      addNode() { return this; }
      addEdge() { return this; }
      addConditionalEdges() { return this; }
      compile() { return { invoke: vi.fn() }; }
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
vi.mock("../db/schema.js", () => ({
  tickets: { __name: "tickets", id: "id", status: "status", cycleId: "cycleId", epicKey: "epicKey", jiraKey: "jiraKey" },
  issues: { __name: "issues", id: "id" },
  iterationCycles: { __name: "iteration_cycles", id: "id", epicKey: "epicKey" },
  fixAttempts: { __name: "fix_attempts", id: "id", ticketId: "ticketId", branch: "branch", createdAt: "createdAt" },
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
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  runWithCycleLogger: async (_id: string, fn: () => any) => fn(),
}));
vi.mock("../lib/repo-config.js", () => ({
  assertTargetRepoConfigured: () => "/fake/target-repo",
  ensureFreshQaBase: vi.fn(async () => {}),
  assertRepoReadyForCycle: vi.fn(),
}));
const gitCalls: string[][] = [];
vi.mock("../lib/exec.js", () => ({
  run: vi.fn(async (_cmd: string, args: string[]) => {
    gitCalls.push(args);
    // The recovered branch is not yet merged into QA.
    if (args[0] === "merge-base") throw new Error("not an ancestor");
    return "";
  }),
}));
vi.mock("../lib/mutex.js", () => ({ gitRepoMutex: { acquire: async () => () => {} } }));
const tracker = {
  ensureEpic: vi.fn(),
  createTicket: vi.fn(),
  transitionTicket: vi.fn(async () => {}),
  comment: vi.fn(async () => {}),
};
vi.mock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => tracker }));
vi.mock("../integrations/vcs/factory.js", () => ({ getVcsProvider: () => ({ authenticatedRemoteUrl: () => null }) }));
vi.mock("../triage/triage-from-reports.js", () => ({ triageFromReports: vi.fn() }));
vi.mock("../development/developer-agent.js", () => ({ fixTicketOnBranch: vi.fn(), fixBuildErrors: vi.fn(), recordFixAttempts: vi.fn() }));
vi.mock("../review/reviewer-agent.js", () => ({ reviewBranch: vi.fn() }));
vi.mock("../deploy/deploy-agent.js", () => ({ deployBranch: vi.fn() }));
vi.mock("../release/release-agent.js", () => ({ runReleaseAgent: vi.fn() }));
vi.mock("../integrations/observability.js", () => ({ withSpan: async (_n: string, fn: () => any) => fn(), initObservability: vi.fn() }));
vi.mock("../observability/agent-tracing.js", () => ({ runAgentTrace: async (_n: string, fn: () => any) => fn() }));
vi.mock("../observability/anthropic-tracing.js", () => ({ runIssueResolutionPipeline: async (fn: () => any) => fn() }));
vi.mock("../observability/pipeline-context.js", () => ({ runWithPipelineContext: async (_c: any, fn: () => any) => fn(), setPipelineCycleNumber: vi.fn() }));
vi.mock("../observability/silent-langgraph-tracer.js", () => ({ SilentLangGraphTracer: class {} }));
vi.mock("../lib/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../lib/notify.js", () => ({ notifyUnrecoverableError: vi.fn() }));
vi.mock("../integrations/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../integrations/report-template.js", () => ({ renderPreProcessEmailHtml: vi.fn(), renderPreProcessEmailText: vi.fn() }));
vi.mock("../lib/config.js", () => ({ LABEL_PREFIX_SLUG: "test", LABEL_PREFIX: "TEST", JIRA_BASE_URL: null }));

let rows: Record<string, any[]>;
const inserts: unknown[] = [];

const fakeDb = {
  select: () => ({
    from: (table: any) => ({
      where: (pred?: Pred) => Promise.resolve((rows[table.__name] ?? []).filter((r) => (pred ? pred(r) : true))),
    }),
  }),
  update: (table: any) => ({
    set: (values: any) => ({
      where: (pred: Pred) => {
        for (const r of (rows[table.__name] ?? []).filter(pred)) Object.assign(r, values);
        return Promise.resolve();
      },
    }),
  }),
  insert: (table: any) => {
    inserts.push(table.__name);
    return { values: () => ({ returning: async () => [] }) };
  },
};

beforeEach(async () => {
  vi.clearAllMocks();
  gitCalls.length = 0;
  inserts.length = 0;
  Object.assign((await import("../db/client.js")).db, fakeDb);
  rows = {
    iteration_cycles: [{ id: "c1", epicKey: "EP-1", mode: "full", endedAt: null }],
    tickets: [
      // c1: 2 of 5 fixed, then the run errored mid-batch
      { id: "t1", cycleId: "c1", status: "done", jiraKey: "AB-1", issueIds: [] },
      { id: "t2", cycleId: "c1", status: "done", jiraKey: "AB-2", issueIds: [] },
      { id: "t3", cycleId: "c1", status: "in_review", jiraKey: "AB-3", issueIds: [] }, // committed + pushed, not verified
      { id: "t4", cycleId: "c1", status: "in_progress", jiraKey: "AB-4", issueIds: [] }, // claimed, never committed
      { id: "t5", cycleId: "c1", status: "in_progress", jiraKey: "AB-5", issueIds: [] },
      // another cycle's unresolved ticket
      { id: "o1", cycleId: "c0", status: "open", jiraKey: "ZZ-1", issueIds: [] },
    ],
    fix_attempts: [{ id: "fa3", ticketId: "t3", branch: "test/batch-AB-3", createdAt: new Date("2026-12-01T10:00:00Z") }],
  };
});

const status = (id: string) => rows.tickets.find((t) => t.id === id)!.status;

describe("continue after '2 of 5 fixed, then error'", () => {
  it("recovers the committed ticket on its branch and resets the never-committed ones to open — done and other-cycle tickets untouched", async () => {
    const { recoverDanglingWorkNode } = await import("./graph.js");

    const result = await recoverDanglingWorkNode({ cycleId: "c1", mode: "full", epicKey: null } as any);

    expect(result).toMatchObject({ branch: "test/batch-AB-3", fixedTicketIds: ["t3"], epicKey: "EP-1", freshScan: false });
    expect(status("t3")).toBe("in_review");
    expect(status("t4")).toBe("open");
    expect(status("t5")).toBe("open");
    expect(status("t1")).toBe("done");
    expect(status("t2")).toBe("done");
    expect(status("o1")).toBe("open");
    expect(tracker.ensureEpic).not.toHaveBeenCalled();
    expect(tracker.createTicket).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it("prepareBranch then claims only this cycle's open tickets (the 3 unresolved minus the one already on its branch)", async () => {
    const { recoverDanglingWorkNode, prepareBranchNode } = await import("./graph.js");
    await recoverDanglingWorkNode({ cycleId: "c1", mode: "full", epicKey: null } as any);

    const result = await prepareBranchNode({ cycleId: "c1", mode: "full", epicKey: "EP-1" } as any);

    expect(result.openTicketIds).toEqual(["t4", "t5"]);
    expect(status("t4")).toBe("in_progress");
    expect(status("t5")).toBe("in_progress");
    expect(status("t3")).toBe("in_review");
    expect(status("t1")).toBe("done");
    expect(status("t2")).toBe("done");
    expect(status("o1")).toBe("open");
    expect(tracker.transitionTicket.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual(["AB-4", "AB-5"]);
    expect(tracker.ensureEpic).not.toHaveBeenCalled();
    expect(tracker.createTicket).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it("with nothing stranded, prepareBranch claims exactly the 3 unresolved open tickets of the cycle", async () => {
    for (const id of ["t3", "t4", "t5"]) rows.tickets.find((t) => t.id === id)!.status = "open";
    const { prepareBranchNode } = await import("./graph.js");

    const result = await prepareBranchNode({ cycleId: "c1", mode: "full", epicKey: "EP-1" } as any);

    expect(result.openTicketIds).toEqual(["t3", "t4", "t5"]);
    expect(["t1", "t2"].map(status)).toEqual(["done", "done"]);
    expect(status("o1")).toBe("open");
  });
});
