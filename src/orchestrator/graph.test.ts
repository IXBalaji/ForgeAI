import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("@langchain/langgraph", () => {
  const Annotation = Object.assign(
    (config: any) => config,
    { Root: (config: any) => config },
  );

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

// Column references are plain strings so the fake drizzle operators below can
// evaluate conditions against in-memory rows (same style as
// triage-from-reports.test.ts).
const TICKETS_TABLE = { __name: "tickets", id: "id", status: "status", cycleId: "cycleId", epicKey: "epicKey", jiraKey: "jiraKey" };
const FIX_ATTEMPTS_TABLE = { __name: "fix_attempts", id: "id", ticketId: "ticketId", branch: "branch", createdAt: "createdAt" };
const CYCLES_TABLE = { __name: "iteration_cycles", id: "id", epicKey: "epicKey" };
vi.mock("../db/schema.js", () => ({
  tickets: TICKETS_TABLE,
  issues: { __name: "issues", id: "id" },
  iterationCycles: CYCLES_TABLE,
  fixAttempts: FIX_ATTEMPTS_TABLE,
  reportsGenerated: { __name: "reports_generated", cycleId: "cycleId", type: "type" },
  ticketStatusHistory: { __name: "ticket_status_history" },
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

interface FakeDbState {
  rows: Record<string, any[]>;
  updates: Array<{ table: string; values: any; matched: string[] }>;
}

function buildFakeDb(state: FakeDbState) {
  const rowsOf = (table: any): any[] => state.rows[table.__name] ?? [];
  return {
    select: () => ({
      from: (table: any) => ({
        where: (pred?: Pred) => Promise.resolve(rowsOf(table).filter((r) => (pred ? pred(r) : true))),
      }),
    }),
    insert: (table: any) => ({
      values: (values: any) => {
        (state.rows[table.__name] ??= []).push(values);
        return Promise.resolve();
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (pred: Pred) => {
          const matched = rowsOf(table).filter((r) => pred(r));
          state.updates.push({ table: table.__name, values, matched: matched.map((r) => r.id) });
          for (const r of matched) Object.assign(r, values);
          return Promise.resolve();
        },
      }),
    }),
  };
}
vi.mock("../triage/triage-from-reports.js", () => ({ triageFromReports: vi.fn() }));
vi.mock("../development/developer-agent.js", () => ({
  fixTicketOnBranch: vi.fn(),
  fixBuildErrors: vi.fn(),
}));
vi.mock("../review/reviewer-agent.js", () => ({ reviewBranch: vi.fn() }));
vi.mock("../deploy/deploy-agent.js", () => ({ deployBranch: vi.fn() }));
vi.mock("../release/release-agent.js", () => ({ runReleaseAgent: vi.fn() }));
vi.mock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => ({ ensureEpic: vi.fn() }) }));
vi.mock("../integrations/vcs/factory.js", () => ({ getVcsProvider: () => ({ authenticatedRemoteUrl: () => null }) }));
vi.mock("../integrations/observability.js", () => ({ withSpan: async (_name: string, fn: () => any) => fn(), initObservability: vi.fn() }));
vi.mock("../observability/agent-tracing.js", () => ({ runAgentTrace: async (_name: string, fn: () => any) => fn() }));
vi.mock("../observability/anthropic-tracing.js", () => ({ runIssueResolutionPipeline: async (_name: string, fn: () => any) => fn() }));
vi.mock("../observability/pipeline-context.js", () => ({ runWithPipelineContext: async (_ctx: any, fn: () => any) => fn(), setPipelineCycleNumber: vi.fn() }));
vi.mock("../observability/silent-langgraph-tracer.js", () => ({ SilentLangGraphTracer: class {} }));
vi.mock("../lib/exec.js", () => ({ run: vi.fn() }));
vi.mock("../lib/mutex.js", () => ({ gitRepoMutex: { acquire: vi.fn() } }));
vi.mock("../lib/retry.js", () => ({ withRetry: async (fn: () => any) => fn() }));
vi.mock("../lib/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../lib/notify.js", () => ({ notifyUnrecoverableError: vi.fn() }));
vi.mock("../integrations/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../integrations/report-template.js", () => ({ renderPreProcessEmailHtml: vi.fn(), renderPreProcessEmailText: vi.fn() }));
vi.mock("../lib/config.js", () => ({ LABEL_PREFIX_SLUG: "test", LABEL_PREFIX: "TEST", JIRA_BASE_URL: null }));

describe("routeAfterTriage", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("returns release once every ticket tied to this cycle's epic is done/parked/flagged", async () => {
    vi.doMock("../db/client.js", () => ({
      db: { select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }) },
    }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 0, epicKey: "EPIC-1" } as any);
    expect(result).toBe("release");
  });

  it("continues fixing while this cycle still has unresolved (open/in_review) tickets", async () => {
    vi.doMock("../db/client.js", () => ({
      db: { select: () => ({ from: () => ({ where: () => Promise.resolve([{ id: "t1" }]) }) }) },
    }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 0, epicKey: "EPIC-1" } as any);
    expect(result).toBe("preProcessEmail");
  });

  it("releases once MAX_CYCLES is reached regardless of unresolved tickets", async () => {
    vi.doMock("../db/client.js", () => ({
      db: { select: () => ({ from: () => ({ where: () => Promise.resolve([{ id: "t1" }]) }) }) },
    }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 20, epicKey: "EPIC-1" } as any);
    expect(result).toBe("release");
  });

  it("stops at preProcessEmail for 'triage' mode even when every ticket is already resolved", async () => {
    // Simulates the edge case where this triage pass found zero new
    // violations and every ticket happens to already be "done" from an
    // earlier full-mode run — triage mode must never fall through to release.
    vi.doMock("../db/client.js", () => ({
      db: { select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }) },
    }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 0, mode: "triage", epicKey: "EPIC-1" } as any);
    expect(result).toBe("preProcessEmail");
  });

  it("releases when all tickets of THIS cycle are resolved even if another cycle has open tickets", async () => {
    const state: FakeDbState = {
      rows: {
        tickets: [
          { id: "mine-done", cycleId: "cycle-1", status: "done", epicKey: null },
          { id: "mine-parked", cycleId: "cycle-1", status: "parked", epicKey: null },
          { id: "other-open", cycleId: "cycle-0", status: "open", epicKey: null },
          { id: "legacy-review", cycleId: null, status: "in_review", epicKey: null },
        ],
      },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 1, mode: "full", epicKey: null } as any);
    expect(result).toBe("release");
  });

  it("keeps fixing when THIS cycle still has an unresolved ticket", async () => {
    const state: FakeDbState = {
      rows: {
        tickets: [
          { id: "mine-open", cycleId: "cycle-1", status: "in_review", epicKey: null },
          { id: "other-done", cycleId: "cycle-0", status: "done", epicKey: null },
        ],
      },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { routeAfterTriage } = await import("./graph.js");
    const result = await routeAfterTriage({ cycleId: "cycle-1", cycleNumber: 1, mode: "full", epicKey: null } as any);
    expect(result).toBe("preProcessEmail");
  });
});

describe("recoverDanglingWorkNode", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("ignores stranded tickets of another cycle (and legacy cycle-less ones), logging them at warn", async () => {
    const state: FakeDbState = {
      rows: {
        tickets: [
          { id: "other-1", cycleId: "cycle-0", status: "in_progress", jiraKey: "A-1" },
          { id: "legacy-1", cycleId: null, status: "in_review", jiraKey: "A-2" },
        ],
        fix_attempts: [
          { id: "fa-1", ticketId: "other-1", branch: "fix/old", createdAt: new Date("2026-11-01") },
        ],
      },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { recoverDanglingWorkNode } = await import("./graph.js");
    const { logger } = await import("../lib/logger.js");

    const result = await recoverDanglingWorkNode({ cycleId: "cycle-1", mode: "full", epicKey: null } as any);

    expect(result).toEqual({});
    // No status reset and no branch recovery for another cycle's tickets.
    expect(state.updates).toEqual([]);
    expect(state.rows.tickets.map((t) => t.status)).toEqual(["in_progress", "in_review"]);
    const warnings = (logger.warn as any).mock.calls.map((c: any[]) => String(c[1]));
    expect(warnings.some((w: string) => w.includes("cycle-0"))).toBe(true);
    expect(warnings.some((w: string) => /legacy|no cycle/i.test(w))).toBe(true);
  });

  it("still resets this cycle's stuck ticket with no recoverable branch back to open", async () => {
    const state: FakeDbState = {
      rows: {
        tickets: [
          { id: "mine-1", cycleId: "cycle-1", status: "in_progress", jiraKey: "A-3" },
          { id: "other-1", cycleId: "cycle-0", status: "in_progress", jiraKey: "A-1" },
        ],
        fix_attempts: [],
      },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { recoverDanglingWorkNode } = await import("./graph.js");

    const result = await recoverDanglingWorkNode({ cycleId: "cycle-1", mode: "full", epicKey: null } as any);

    expect(result).toEqual({});
    expect(state.rows.tickets.find((t) => t.id === "mine-1")!.status).toBe("open");
    expect(state.rows.tickets.find((t) => t.id === "other-1")!.status).toBe("in_progress");
  });
});

describe("routeAfterScan", () => {
  it("stops at 'finish' for 'scan' mode", async () => {
    const { routeAfterScan } = await import("./graph.js");
    expect(routeAfterScan({ mode: "scan" } as any)).toBe("finish");
  });

  it("continues to triage for 'triage' and 'full' modes", async () => {
    const { routeAfterScan } = await import("./graph.js");
    expect(routeAfterScan({ mode: "triage" } as any)).toBe("triage");
    expect(routeAfterScan({ mode: "full" } as any)).toBe("triage");
  });
});

describe("routeAfterPreProcessEmail", () => {
  it("stops at 'finish' for 'triage' mode (no fixing attempted)", async () => {
    const { routeAfterPreProcessEmail } = await import("./graph.js");
    expect(routeAfterPreProcessEmail({ mode: "triage" } as any)).toBe("finish");
  });

  it("continues to prepareBranch for 'full' mode", async () => {
    const { routeAfterPreProcessEmail } = await import("./graph.js");
    expect(routeAfterPreProcessEmail({ mode: "full" } as any)).toBe("prepareBranch");
  });
});

describe("epic close wiring", () => {
  const closeCycleEpic = vi.fn();
  beforeEach(() => {
    vi.resetModules();
    closeCycleEpic.mockReset();
    vi.doMock("./close-epic.js", () => ({ closeCycleEpic }));
    vi.doMock("./failure-category.js", () => ({
      categorizeCycleFailure: (e: Error) => ({ category: "x", reason: e.message }),
      formatCycleFailedSentinel: () => "",
    }));
  });

  it("releaseNode closes the epic as completed after the release agent", async () => {
    const state: FakeDbState = { rows: { iteration_cycles: [{ id: "c1" }] }, updates: [] };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const order: string[] = [];
    const { runReleaseAgent } = await import("../release/release-agent.js");
    (runReleaseAgent as any).mockImplementation(async () => { order.push("release"); });
    closeCycleEpic.mockImplementation(async () => { order.push("close"); });
    const { releaseNode } = await import("./graph.js");
    await releaseNode({ cycleId: "c1" } as any);
    expect(order).toEqual(["release", "close"]);
    expect(closeCycleEpic).toHaveBeenCalledWith("c1", "completed");
  });

  it("finishNode closes the epic as completed", async () => {
    const state: FakeDbState = { rows: { iteration_cycles: [{ id: "c1" }] }, updates: [] };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { finishNode } = await import("./graph.js");
    await finishNode({ cycleId: "c1", mode: "scan" } as any);
    expect(state.updates[0].values.endedAt).toBeInstanceOf(Date);
    expect(closeCycleEpic).toHaveBeenCalledWith("c1", "completed");
  });

  it("failure path closes the epic with outcome failed and a redacted, truncated reason", async () => {
    const { closeEpicOnFailure } = await import("./graph.js");
    await closeEpicOnFailure("c1", new Error("x".repeat(500)));
    expect(closeCycleEpic).toHaveBeenCalledTimes(1);
    const [id, outcome, details] = closeCycleEpic.mock.calls[0];
    expect([id, outcome]).toEqual(["c1", "failed"]);
    expect(details.reason.length).toBe(300);
  });

  it("failure path never throws even if closing blows up", async () => {
    closeCycleEpic.mockRejectedValue(new Error("kaput"));
    const { closeEpicOnFailure } = await import("./graph.js");
    await expect(closeEpicOnFailure("c1", new Error("orig"))).resolves.toBeUndefined();
  });
});

describe("ticket status history at graph call sites", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("cleanup resets only this run's in_progress tickets to open and records orchestrator history", async () => {
    const state: FakeDbState = {
      rows: {
        tickets: [
          { id: "a", cycleId: "cycle-1", status: "in_progress" },
          { id: "b", cycleId: "cycle-1", status: "in_review" },
          { id: "c", cycleId: "cycle-1", status: "in_progress" }, // not part of this run's batch
        ],
      },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { cleanupNode } = await import("./graph.js");

    await cleanupNode({ cycleId: "cycle-1", reviewVerdict: "approved", retryCount: 0, openTicketIds: ["a", "b"], fixedTicketIds: ["b"], branch: "x", worktreeDir: null } as any);

    expect(state.rows.tickets.map((t) => [t.id, t.status])).toEqual([["a", "open"], ["b", "in_review"], ["c", "in_progress"]]);
    expect(state.rows.ticket_status_history).toEqual([
      expect.objectContaining({ ticketId: "a", cycleId: "cycle-1", fromStatus: "in_progress", toStatus: "open", actor: "orchestrator" }),
    ]);
  });

  it("fixNext rolls a ticket back to open with developer history when the fix throws", async () => {
    const state: FakeDbState = {
      rows: { tickets: [{ id: "t1", cycleId: "cycle-1", status: "in_progress", jiraKey: null }] },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const developer = await import("../development/developer-agent.js");
    (developer.fixTicketOnBranch as any).mockRejectedValueOnce(new Error("boom"));
    const { fixNextNode } = await import("./graph.js");

    const result = await fixNextNode({ cycleId: "cycle-1", openTicketIds: ["t1"], currentTicketIndex: 0, fixedTicketIds: [], worktreeDir: "/w" } as any);

    expect(result).toEqual({ currentTicketIndex: 1 });
    expect(state.rows.tickets[0].status).toBe("open");
    expect(state.rows.ticket_status_history).toEqual([
      expect.objectContaining({ ticketId: "t1", fromStatus: "in_progress", toStatus: "open", actor: "developer", note: "fix threw an error" }),
    ]);
  });

  it("recoverDanglingWork resets an orphaned in_progress ticket with orchestrator history", async () => {
    const state: FakeDbState = {
      rows: { tickets: [{ id: "mine-1", cycleId: "cycle-1", status: "in_progress", jiraKey: "A-3" }], fix_attempts: [] },
      updates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { recoverDanglingWorkNode } = await import("./graph.js");
    await recoverDanglingWorkNode({ cycleId: "cycle-1", mode: "full", epicKey: null } as any);
    expect(state.rows.ticket_status_history).toEqual([
      expect.objectContaining({ ticketId: "mine-1", fromStatus: "in_progress", toStatus: "open", actor: "orchestrator" }),
    ]);
  });
});
