import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("langsmith/traceable", () => ({ traceable: (fn: any) => fn }));

const TICKETS_TABLE = { __name: "tickets", id: "id", category: "category", status: "status", cycleId: "cycleId" };
const ISSUES_TABLE = { __name: "issues", id: "id", scanRunId: "scanRunId", status: "status" };

const HISTORY_TABLE = { __name: "ticket_status_history" };
const historyRows: any[] = [];
vi.mock("../db/schema.js", () => ({ issues: ISSUES_TABLE, tickets: TICKETS_TABLE, ticketStatusHistory: HISTORY_TABLE }));
vi.mock("../lib/config.js", () => ({
  LABEL_PREFIX: "TEST",
  cycleLabel: (cycleId: string) => `cycle-${cycleId}`,
}));
vi.mock("./categorize.js", () => ({ categorize: (ruleId: string) => `category:${ruleId}` }));

type Pred = (row: any) => boolean;
vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  isNull: (col: string): Pred => (row) => row[col] === null || row[col] === undefined,
  inArray: (col: string, vals: unknown[]): Pred => (row) => vals.includes(row[col]),
  and: (...preds: Pred[]): Pred => (row) => preds.every((p) => p(row)),
}));

interface FakeState {
  ticketRows: any[];
  issueRows: any[];
  ticketUpdates: any[];
}

function buildFakeDb(state: FakeState) {
  let seq = 0;
  const rowsOf = (table: any) => (table === TICKETS_TABLE ? state.ticketRows : state.issueRows);
  return {
    select: () => ({ from: (table: any) => ({ where: (pred: Pred) => Promise.resolve(rowsOf(table).filter(pred)) }) }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (pred: Pred) => {
          if (table === TICKETS_TABLE) state.ticketUpdates.push(values);
          for (const r of rowsOf(table)) if (pred(r)) Object.assign(r, values);
          return Promise.resolve();
        },
      }),
    }),
    insert: (table: any) => ({
      values: (values: any) => {
        if (table === HISTORY_TABLE) {
          historyRows.push(values);
          return Promise.resolve();
        }
        const row = { id: `new-${++seq}`, ...values };
        rowsOf(table).push(row);
        return Object.assign(Promise.resolve(), { returning: () => Promise.resolve([{ id: row.id }]) });
      },
    }),
  };
}

describe("runTriageAgent — cycle scoping", () => {
  let trackerMock: any;

  const freshState = (ticketRows: any[]): FakeState => ({
    ticketRows,
    issueRows: [{ id: "issue-1", scanRunId: "scan-1", status: "open", wcagRule: "label", selector: "#email", pageUrl: "https://x/signup", severity: "serious" }],
    ticketUpdates: [],
  });

  beforeEach(() => {
    historyRows.length = 0;
    vi.resetModules();
    trackerMock = {
      createTicket: vi.fn().mockResolvedValue("NEW-1"),
      updateTicket: vi.fn().mockResolvedValue(undefined),
      transitionTicket: vi.fn().mockResolvedValue(undefined),
    };
    vi.doMock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => trackerMock }));
  });

  async function run(state: FakeState, cycleId: string | null) {
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));
    const { runTriageAgent } = await import("./triage-agent.js");
    return runTriageAgent("scan-1", "EPIC-B", cycleId);
  }

  it("creates a new ticket in a new cycle for an existing category", async () => {
    const state = freshState([{ id: "t-A", jiraKey: "AB-1", epicKey: "EPIC-A", category: "category:label", issueIds: ["old"], status: "done", cycleId: "cycle-A" }]);
    const result = await run(state, "cycle-B");

    expect(trackerMock.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ epicKey: "EPIC-B", labels: expect.arrayContaining(["TEST", "cycle-cycle-B"]) }),
    );
    expect(trackerMock.transitionTicket).not.toHaveBeenCalled();
    expect(trackerMock.updateTicket).not.toHaveBeenCalled();
    expect(state.ticketRows[0]).toMatchObject({ status: "done", cycleId: "cycle-A" });
    const b = state.ticketRows.filter((r) => r.cycleId === "cycle-B");
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ jiraKey: "NEW-1", status: "open", issueIds: ["issue-1"] });
    expect(result.ticketsCreated).toBe(1);
    expect(historyRows).toEqual([
      expect.objectContaining({ ticketId: b[0].id, cycleId: "cycle-B", fromStatus: null, toStatus: "open", actor: "triage", note: "created" }),
    ]);
  });

  it("merges into this cycle's open ticket", async () => {
    const state = freshState([{ id: "t-B", jiraKey: "AB-2", category: "category:label", issueIds: ["old"], status: "in_review", cycleId: "cycle-B" }]);
    const result = await run(state, "cycle-B");

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "AB-2" }));
    expect(state.ticketRows[0].issueIds).toEqual(["old", "issue-1"]);
    expect(result.ticketsUpdated).toBe(1);
  });

  it("reopens this cycle's done ticket in place with fresh issueIds", async () => {
    const state = freshState([{ id: "t-B", jiraKey: "AB-2", category: "category:label", issueIds: ["old"], status: "done", cycleId: "cycle-B" }]);
    await run(state, "cycle-B");

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.transitionTicket).toHaveBeenCalledWith("AB-2", "To Do");
    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "AB-2" }));
    expect(state.ticketRows).toHaveLength(1);
    expect(state.ticketRows[0]).toMatchObject({ status: "open", issueIds: ["issue-1"] });
    expect(historyRows).toEqual([
      expect.objectContaining({ ticketId: "t-B", cycleId: "cycle-B", fromStatus: "done", toStatus: "open", actor: "triage" }),
    ]);
  });

  for (const held of ["parked", "flagged"]) {
    it(`${held} ticket in this cycle is skipped untouched`, async () => {
      const state = freshState([{ id: "t-B", jiraKey: "AB-2", category: "category:label", issueIds: ["old"], status: held, cycleId: "cycle-B" }]);
      await run(state, "cycle-B");

      expect(trackerMock.createTicket).not.toHaveBeenCalled();
      expect(trackerMock.updateTicket).not.toHaveBeenCalled();
      expect(trackerMock.transitionTicket).not.toHaveBeenCalled();
      expect(state.ticketRows).toHaveLength(1);
      expect(state.ticketRows[0]).toMatchObject({ status: held, issueIds: ["old"] });
      expect(state.ticketUpdates).toHaveLength(0);
    });
  }

  it("with a null cycleId matches only cycle-less tickets and adds no cycle label", async () => {
    const state = freshState([
      { id: "t-A", jiraKey: "AB-1", category: "category:label", issueIds: [], status: "open", cycleId: "cycle-A" },
      { id: "t-L", jiraKey: "AB-2", category: "category:label", issueIds: [], status: "open", cycleId: null },
    ]);
    await run(state, null);

    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "AB-2", labels: ["TEST", "a11y:label"] }));
    expect(state.ticketRows.find((r) => r.id === "t-A").issueIds).toEqual([]);
  });
});
