import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("../db/client.js", () => ({ db: {} }));

const TICKETS_TABLE = { __name: "tickets", id: "id", status: "status", cycleId: "cycleId", jiraKey: "jiraKey" };
const CYCLES_TABLE = { __name: "iteration_cycles", id: "id", epicKey: "epicKey", epicClosedAt: "epicClosedAt" };
vi.mock("../db/schema.js", () => ({ tickets: TICKETS_TABLE, iterationCycles: CYCLES_TABLE }));

type Pred = (row: any) => boolean;
vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  and: (...preds: Array<Pred | undefined>): Pred => (row) => preds.every((p) => !p || p(row)),
}));

const warn = vi.fn();
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: (...a: unknown[]) => warn(...a), error: vi.fn() } }));
const logAudit = vi.fn();
vi.mock("../lib/audit-log.js", () => ({ logAudit: (e: unknown) => logAudit(e) }));
const closeEpic = vi.fn();
vi.mock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => ({ closeEpic }) }));

let rows: Record<string, any[]>;
const fakeDb = {
  select: () => ({
    from: (table: any) => ({
      where: (pred: Pred) => Promise.resolve((rows[table.__name] ?? []).filter(pred)),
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
};

beforeEach(async () => {
  vi.clearAllMocks();
  const client = await import("../db/client.js");
  Object.assign(client.db, fakeDb);
  rows = {
    iteration_cycles: [{ id: "c1", epicKey: "EP-1", epicClosedAt: null }],
    tickets: [
      { id: "t1", cycleId: "c1", status: "done", jiraKey: "A-1" },
      { id: "t2", cycleId: "c1", status: "parked", jiraKey: "A-2" },
      { id: "t3", cycleId: "c1", status: "flagged", jiraKey: "A-3" },
      { id: "t4", cycleId: "c1", status: "open", jiraKey: "A-4" },
      { id: "t5", cycleId: "other", status: "open", jiraKey: "B-9" },
    ],
  };
});

describe("closeCycleEpic", () => {
  it("closes the epic with a summary naming unresolved tickets of this cycle only", async () => {
    const { closeCycleEpic } = await import("./close-epic.js");
    await closeCycleEpic("c1", "completed");
    expect(closeEpic).toHaveBeenCalledTimes(1);
    const [key, comment] = closeEpic.mock.calls[0];
    expect(key).toBe("EP-1");
    expect(comment).toContain("Cycle completed");
    expect(comment).toContain("1 done, 1 parked, 1 flagged, 1 open");
    expect(comment).toContain("Parked: A-2");
    expect(comment).toContain("Flagged: A-3");
    expect(comment).toContain("Open: A-4");
    expect(comment).not.toContain("B-9");
    expect(rows.iteration_cycles[0].epicClosedAt).toBeInstanceOf(Date);
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "epic.closed", actor: "orchestrator", entityType: "epic", entityId: "EP-1", status: "success" }),
    );
  });

  it("is idempotent (second call makes no Jira call)", async () => {
    const { closeCycleEpic } = await import("./close-epic.js");
    await closeCycleEpic("c1", "completed");
    await closeCycleEpic("c1", "completed");
    expect(closeEpic).toHaveBeenCalledTimes(1);
  });

  it("skips when the cycle has no epic", async () => {
    rows.iteration_cycles[0].epicKey = null;
    const { closeCycleEpic } = await import("./close-epic.js");
    await closeCycleEpic("c1", "completed");
    expect(closeEpic).not.toHaveBeenCalled();
  });

  it("includes the failure reason for outcome failed", async () => {
    const { closeCycleEpic } = await import("./close-epic.js");
    await closeCycleEpic("c1", "failed", { reason: "boom", failedNode: "scan" });
    const comment = closeEpic.mock.calls[0][1] as string;
    expect(comment).toContain("Cycle failed");
    expect(comment).toContain("boom");
    expect(comment).toContain("scan");
  });

  it("says abandoned for outcome abandoned", async () => {
    const { closeCycleEpic } = await import("./close-epic.js");
    await closeCycleEpic("c1", "abandoned");
    expect(closeEpic.mock.calls[0][1]).toContain("Cycle abandoned");
  });

  it("does not throw on a Jira error, logs it, leaves epicClosedAt null so it can retry", async () => {
    closeEpic.mockRejectedValueOnce(new Error("jira down"));
    const { closeCycleEpic } = await import("./close-epic.js");
    await expect(closeCycleEpic("c1", "completed")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(rows.iteration_cycles[0].epicClosedAt).toBeNull();
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "epic.closed", status: "failure" }));
    await closeCycleEpic("c1", "completed");
    expect(closeEpic).toHaveBeenCalledTimes(2);
    expect(rows.iteration_cycles[0].epicClosedAt).toBeInstanceOf(Date);
  });
});
