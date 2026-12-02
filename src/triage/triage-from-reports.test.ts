import { describe, expect, it, vi, beforeEach } from "vitest";
import crypto from "node:crypto";

vi.mock("dotenv/config", () => ({}));

// Column references are plain strings so the fake drizzle operators below can
// evaluate conditions against in-memory rows.
const TICKETS_TABLE = {
  __name: "tickets",
  id: "id",
  jiraKey: "jiraKey",
  epicKey: "epicKey",
  category: "category",
  issueIds: "issueIds",
  status: "status",
  cycleId: "cycleId",
};
const ISSUES_TABLE = { __name: "issues", id: "id", fingerprint: "fingerprint", status: "status" };
const SCAN_RUNS_TABLE = { __name: "scan_runs", id: "id" };
const HISTORY_TABLE = { __name: "ticket_status_history" };

vi.mock("../db/schema.js", () => ({
  scanRuns: SCAN_RUNS_TABLE,
  issues: ISSUES_TABLE,
  tickets: TICKETS_TABLE,
  ticketStatusHistory: HISTORY_TABLE,
}));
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

function fingerprintOf(ruleId: string, selector: string, pageUrl: string): string {
  return crypto.createHash("sha256").update(`${ruleId}:${selector}:${pageUrl}`).digest("hex");
}

interface FakeState {
  ticketRows: any[];
  issueRows: any[];
  ticketUpdates: Array<{ where: any; values: any }>;
  issueUpdates: Array<{ where: any; values: any }>;
  historyRows?: any[];
}

function buildFakeDb(state: FakeState) {
  let seq = 0;
  const rowsOf = (table: any): any[] =>
    table === TICKETS_TABLE ? state.ticketRows : table === ISSUES_TABLE ? state.issueRows : [];
  const withLimit = (rows: any[]) => Object.assign(Promise.resolve(rows), { limit: (n: number) => Promise.resolve(rows.slice(0, n)) });

  return {
    select: () => ({
      from: (table: any) => ({
        where: (pred?: Pred) => withLimit(rowsOf(table).filter((r) => (pred ? pred(r) : true))),
        limit: (n: number) => Promise.resolve(rowsOf(table).slice(0, n)),
      }),
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (pred: Pred) => {
          if (table === TICKETS_TABLE) state.ticketUpdates.push({ where: pred, values });
          if (table === ISSUES_TABLE) state.issueUpdates.push({ where: pred, values });
          for (const r of rowsOf(table)) if (pred(r)) Object.assign(r, values);
          return Promise.resolve();
        },
      }),
    }),
    insert: (table: any) => ({
      values: (values: any) => {
        if (table === SCAN_RUNS_TABLE) {
          return { returning: () => Promise.resolve([{ id: "scan-run-1" }]) };
        }
        if (table === ISSUES_TABLE) {
          return {
            onConflictDoNothing: () => ({
              returning: () => {
                if (state.issueRows.some((r) => r.fingerprint === values.fingerprint)) return Promise.resolve([]);
                const row = { id: `issue-new-${++seq}`, ...values };
                state.issueRows.push(row);
                return Promise.resolve([row]);
              },
            }),
          };
        }
        if (table === HISTORY_TABLE) {
          (state.historyRows ??= []).push(values);
          return Promise.resolve();
        }
        // tickets: awaitable, with .returning({ id }) for the creation history row
        const row = { id: `ticket-new-${++seq}`, ...values };
        state.ticketRows.push(row);
        return Object.assign(Promise.resolve(), { returning: () => Promise.resolve([{ id: row.id }]) });
      },
    }),
  };
}

describe("triageFromReports — per-ticket fingerprint verification", () => {
  let trackerMock: any;
  let confirmTicketFixedMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    trackerMock = { ensureEpic: vi.fn().mockResolvedValue("EPIC-1"), transitionTicket: vi.fn(), comment: vi.fn() };
    confirmTicketFixedMock = vi.fn();
    vi.doMock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => trackerMock }));
    vi.doMock("../deploy/deploy-agent.js", () => ({ confirmTicketFixed: confirmTicketFixedMock }));
  });

  it("marks an in_review ticket done when none of its issues reproduce in the fresh scan", async () => {
    vi.doMock("./report-reader.js", () => ({
      readReportDir: () => [],
      aggregateByRule: () => [],
    }));
    vi.doMock("./issue-classifier.js", () => ({ classifyIssues: vi.fn() }));
    vi.doMock("./ticket-builder.js", () => ({ buildTicketPayloads: vi.fn() }));

    const state: FakeState = {
      ticketRows: [{ id: "ticket-1", jiraKey: "AB-1", category: "category:label", issueIds: ["issue-1"], status: "in_review", cycleId: "cycle-1" }],
      issueRows: [{ id: "issue-1", fingerprint: fingerprintOf("label", "#email", "https://example.com/signup") }],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    const result = await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(confirmTicketFixedMock).toHaveBeenCalledWith("ticket-1");
    expect(state.issueUpdates).toContainEqual(expect.objectContaining({ values: { status: "resolved" } }));
    expect(result.summary.totalViolationTypes).toBe(0);
  });

  it("reopens an in_review ticket with only the still-failing issues when some reproduce", async () => {
    const ruleId = "label";
    const selector = "#email";
    const pageUrl = "https://example.com/signup";
    const stillFailingFingerprint = fingerprintOf(ruleId, selector, pageUrl);
    const resolvedFingerprint = fingerprintOf("color-contrast", "#footer", "https://example.com/about");

    vi.doMock("./report-reader.js", () => ({
      readReportDir: () => [],
      aggregateByRule: () => [
        {
          ruleId,
          impact: "serious",
          affectedPages: [{ url: pageUrl, fileSlug: "signup", nodes: [{ target: [selector], html: "", failureSummary: null, impact: "serious" }] }],
          totalNodeCount: 1,
        },
      ],
    }));
    vi.doMock("./issue-classifier.js", () => ({ classifyIssues: vi.fn().mockImplementation((issues: any[]) => issues) }));
    vi.doMock("./ticket-builder.js", () => ({ buildTicketPayloads: vi.fn().mockReturnValue([]) }));

    const state: FakeState = {
      ticketRows: [{ id: "ticket-1", jiraKey: "AB-1", category: "category:label", issueIds: ["issue-still-failing", "issue-resolved"], status: "in_review", cycleId: "cycle-1" }],
      issueRows: [
        { id: "issue-still-failing", fingerprint: stillFailingFingerprint },
        { id: "issue-resolved", fingerprint: resolvedFingerprint },
      ],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(confirmTicketFixedMock).not.toHaveBeenCalled();
    expect(state.ticketUpdates).toContainEqual(
      expect.objectContaining({ values: { status: "open", issueIds: ["issue-still-failing"] } }),
    );
    expect(trackerMock.transitionTicket).toHaveBeenCalledWith("AB-1", "To Do");
    expect(state.historyRows).toEqual([
      expect.objectContaining({ ticketId: "ticket-1", cycleId: "cycle-1", fromStatus: "in_review", toStatus: "open", actor: "triage" }),
    ]);
  });

  it("verify only touches in_review tickets of this cycle", async () => {
    vi.doMock("./report-reader.js", () => ({ readReportDir: () => [], aggregateByRule: () => [] }));
    vi.doMock("./issue-classifier.js", () => ({ classifyIssues: vi.fn() }));
    vi.doMock("./ticket-builder.js", () => ({ buildTicketPayloads: vi.fn() }));

    const state: FakeState = {
      ticketRows: [
        { id: "ticket-this", jiraKey: "AB-1", category: "category:label", issueIds: [], status: "in_review", cycleId: "cycle-B" },
        { id: "ticket-other", jiraKey: "AB-2", category: "category:label", issueIds: [], status: "in_review", cycleId: "cycle-A" },
        { id: "ticket-open", jiraKey: "AB-3", category: "category:image-alt", issueIds: [], status: "open", cycleId: "cycle-B" },
      ],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-B", epicKey: "EPIC-B" });

    expect(confirmTicketFixedMock).toHaveBeenCalledTimes(1);
    expect(confirmTicketFixedMock).toHaveBeenCalledWith("ticket-this");
    expect(state.ticketUpdates).toHaveLength(0);
  });
});

describe("triageFromReports — per-cycle ticket filing", () => {
  const ruleId = "label";
  const selector = "#email";
  const pageUrl = "https://example.com/signup";
  const fp = fingerprintOf(ruleId, selector, pageUrl);

  let trackerMock: any;

  const rule = {
    ruleId,
    help: "Form elements must have labels",
    impact: "serious",
    affectedPages: [{ url: pageUrl, fileSlug: "signup", nodes: [{ target: [selector], html: "", failureSummary: null, impact: "serious" }] }],
    totalNodeCount: 1,
  };
  const payload = {
    summary: "[TEST] A11y: Form elements must have labels",
    description: "desc",
    labels: ["a11y", "TEST"],
    priority: "P2",
    issueType: "Bug",
    classified: rule,
  };

  beforeEach(() => {
    vi.resetModules();
    let n = 0;
    trackerMock = {
      ensureEpic: vi.fn().mockResolvedValue("EPIC-B"),
      transitionTicket: vi.fn(),
      comment: vi.fn(),
      createTicket: vi.fn().mockImplementation(() => Promise.resolve(`NEW-${++n}`)),
      updateTicket: vi.fn().mockResolvedValue(undefined),
      // If triage still consulted Jira for cross-cycle matches it would find this.
      findExisting: vi.fn().mockResolvedValue("AB-1"),
    };
    vi.doMock("../integrations/tracker/factory.js", () => ({ getTrackerProvider: () => trackerMock }));
    vi.doMock("../deploy/deploy-agent.js", () => ({ confirmTicketFixed: vi.fn() }));
    vi.doMock("./report-reader.js", () => ({ readReportDir: () => [], aggregateByRule: () => [rule] }));
    vi.doMock("./issue-classifier.js", () => ({ classifyIssues: vi.fn().mockImplementation((i: any[]) => i) }));
    vi.doMock("./ticket-builder.js", () => ({ buildTicketPayloads: vi.fn().mockReturnValue([payload]) }));
  });

  it("cycle B creates a new ticket for a category already ticketed (done) in cycle A — createTicket called, no reopen/transition To Do", async () => {
    const state: FakeState = {
      ticketRows: [{ id: "ticket-A", jiraKey: "AB-1", epicKey: "EPIC-A", category: "category:label", issueIds: ["issue-old"], status: "done", cycleId: "cycle-A" }],
      issueRows: [{ id: "issue-old", fingerprint: fp, status: "resolved" }],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    const result = await triageFromReports({ cycleId: "cycle-B", epicKey: "EPIC-B" });

    expect(trackerMock.createTicket).toHaveBeenCalledTimes(1);
    expect(trackerMock.transitionTicket).not.toHaveBeenCalled();
    expect(trackerMock.findExisting).not.toHaveBeenCalled();
    expect(trackerMock.updateTicket).not.toHaveBeenCalled();
    expect(state.ticketUpdates.filter((u) => u.where(state.ticketRows[0]))).toHaveLength(0);
    expect(state.ticketRows[0]).toMatchObject({ status: "done", cycleId: "cycle-A", epicKey: "EPIC-A" });
    const cycleB = state.ticketRows.filter((r) => r.cycleId === "cycle-B");
    expect(cycleB).toHaveLength(1);
    expect(cycleB[0]).toMatchObject({ jiraKey: "NEW-1", category: "category:label", status: "open" });
    expect(result.dbSync.ticketsCreated).toBe(1);
  });

  it("same cycle second triage merges into the cycle's ticket (createTicket called once total)", async () => {
    const state: FakeState = { ticketRows: [], issueRows: [], ticketUpdates: [], issueUpdates: [] };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });
    const second = await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(trackerMock.createTicket).toHaveBeenCalledTimes(1);
    expect(trackerMock.updateTicket).toHaveBeenCalledTimes(1);
    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "NEW-1" }));
    expect(trackerMock.findExisting).not.toHaveBeenCalled();
    const rows = state.ticketRows.filter((r) => r.cycleId === "cycle-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].issueIds).toHaveLength(1);
    expect(second.dbSync.ticketsCreated).toBe(0);
  });

  it("reused issue row is reset to ticketed", async () => {
    const state: FakeState = {
      ticketRows: [],
      issueRows: [{ id: "issue-old", fingerprint: fp, status: "resolved" }],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-B", epicKey: "EPIC-B" });

    expect(state.issueRows).toHaveLength(1);
    expect(state.issueRows[0].status).toBe("ticketed");
    expect(state.issueUpdates).toContainEqual(expect.objectContaining({ values: { status: "ticketed" } }));
    const [row] = state.ticketRows.filter((r) => r.cycleId === "cycle-B");
    expect(row.issueIds).toEqual(["issue-old"]);
  });

  it("created ticket row has cycleId and Jira labels include cycle-<id>", async () => {
    const state: FakeState = { ticketRows: [], issueRows: [], ticketUpdates: [], issueUpdates: [] };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "c1", epicKey: "EPIC-C1" });

    expect(trackerMock.createTicket).toHaveBeenCalledWith(
      expect.objectContaining({ epicKey: "EPIC-C1", labels: expect.arrayContaining(["a11y", "TEST", "cycle-c1"]) }),
    );
    expect(state.ticketRows).toHaveLength(1);
    expect(state.ticketRows[0]).toMatchObject({ cycleId: "c1", epicKey: "EPIC-C1", jiraKey: "NEW-1", status: "open" });
    expect(state.historyRows).toEqual([
      expect.objectContaining({ ticketId: state.ticketRows[0].id, cycleId: "c1", fromStatus: null, toStatus: "open", actor: "triage", note: "created" }),
    ]);
  });

  it("done ticket in this cycle whose violation resurfaces is reopened — createTicket not called", async () => {
    const state: FakeState = {
      ticketRows: [{ id: "ticket-1", jiraKey: "AB-1", epicKey: "EPIC-1", category: "category:label", issueIds: ["issue-gone"], status: "done", cycleId: "cycle-1" }],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    const result = await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.transitionTicket).toHaveBeenCalledWith("AB-1", "To Do");
    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "AB-1" }));
    expect(state.ticketRows).toHaveLength(1);
    expect(state.ticketRows[0].status).toBe("open");
    expect(state.ticketRows[0].issueIds).toHaveLength(1);
    expect(state.ticketRows[0].issueIds).not.toContain("issue-gone");
    expect(result.dbSync.ticketsCreated).toBe(0);
    expect(state.historyRows).toEqual([
      expect.objectContaining({ ticketId: "ticket-1", cycleId: "cycle-1", fromStatus: "done", toStatus: "open", actor: "triage", note: "violation resurfaced" }),
    ]);
  });

  for (const held of ["parked", "flagged"]) {
    it(`${held} ticket in this cycle — no createTicket, status unchanged, ticket untouched`, async () => {
      const state: FakeState = {
        ticketRows: [{ id: "ticket-1", jiraKey: "AB-1", epicKey: "EPIC-1", category: "category:label", issueIds: ["issue-x"], status: held, cycleId: "cycle-1" }],
        issueRows: [],
        ticketUpdates: [],
        issueUpdates: [],
      };
      vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

      const { triageFromReports } = await import("./triage-from-reports.js");
      const result = await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

      expect(trackerMock.createTicket).not.toHaveBeenCalled();
      expect(trackerMock.updateTicket).not.toHaveBeenCalled();
      expect(trackerMock.transitionTicket).not.toHaveBeenCalled();
      expect(state.ticketRows).toHaveLength(1);
      expect(state.ticketRows[0]).toMatchObject({ status: held, issueIds: ["issue-x"] });
      expect(state.ticketUpdates).toHaveLength(0);
      expect(result.dbSync.ticketsCreated).toBe(0);
      expect(result.tickets[0].jiraKey).toBe("AB-1");
    });
  }

  it("open ticket of another cycle with the same category — a new ticket is created for this cycle", async () => {
    const state: FakeState = {
      ticketRows: [{ id: "ticket-A", jiraKey: "AB-1", epicKey: "EPIC-A", category: "category:label", issueIds: ["issue-a"], status: "open", cycleId: "cycle-A" }],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-B", epicKey: "EPIC-B" });

    expect(trackerMock.createTicket).toHaveBeenCalledTimes(1);
    expect(trackerMock.updateTicket).not.toHaveBeenCalled();
    expect(state.ticketRows[0]).toMatchObject({ status: "open", issueIds: ["issue-a"], epicKey: "EPIC-A" });
    expect(state.ticketUpdates).toHaveLength(0);
    expect(state.ticketRows.filter((r) => r.cycleId === "cycle-B")).toHaveLength(1);
  });

  it("back-fills jiraKey on this cycle's ticket whose earlier Jira create failed", async () => {
    const state: FakeState = {
      ticketRows: [{ id: "ticket-1", jiraKey: null, epicKey: "EPIC-1", category: "category:label", issueIds: [], status: "open", cycleId: "cycle-1" }],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(trackerMock.createTicket).toHaveBeenCalledTimes(1);
    expect(state.ticketRows).toHaveLength(1);
    expect(state.ticketRows[0]).toMatchObject({ jiraKey: "NEW-1", status: "open" });
    expect(state.ticketRows[0].issueIds).toHaveLength(1);
  });

  it("without a cycleId only cycle-less tickets are matched (isNull path) and no cycle label is added", async () => {
    const state: FakeState = {
      ticketRows: [
        { id: "ticket-cycled", jiraKey: "AB-1", category: "category:label", issueIds: [], status: "open", cycleId: "cycle-A" },
        { id: "ticket-legacy", jiraKey: "AB-2", category: "category:label", issueIds: [], status: "open", cycleId: null },
      ],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({});

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.updateTicket).toHaveBeenCalledWith(expect.objectContaining({ key: "AB-2", labels: ["a11y", "TEST"] }));
    expect(state.ticketRows.find((r) => r.id === "ticket-legacy").issueIds).toHaveLength(1);
    expect(state.ticketRows.find((r) => r.id === "ticket-cycled").issueIds).toHaveLength(0);
    expect(state.ticketRows).toHaveLength(2);
  });

  it("continued cycle (5 tickets: 2 done, 3 open) with the same 3 open categories → createTicket not called, tickets merged", async () => {
    const ruleIds = ["label", "image-alt", "color-contrast"];
    const rules = ruleIds.map((id, i) => ({
      ruleId: id,
      help: `help ${id}`,
      impact: "serious",
      affectedPages: [{ url: pageUrl, fileSlug: "signup", nodes: [{ target: [`#el-${i}`], html: "", failureSummary: null, impact: "serious" }] }],
      totalNodeCount: 1,
    }));
    vi.doMock("./report-reader.js", () => ({ readReportDir: () => [], aggregateByRule: () => rules }));
    vi.doMock("./ticket-builder.js", () => ({
      buildTicketPayloads: vi.fn().mockReturnValue(rules.map((r) => ({ ...payload, summary: `[TEST] ${r.help}`, classified: r }))),
    }));
    const state: FakeState = {
      ticketRows: [
        { id: "t-done-1", jiraKey: "AB-1", epicKey: "EPIC-1", category: "category:region", issueIds: [], status: "done", cycleId: "cycle-1" },
        { id: "t-done-2", jiraKey: "AB-2", epicKey: "EPIC-1", category: "category:list", issueIds: [], status: "done", cycleId: "cycle-1" },
        ...ruleIds.map((id, i) => ({ id: `t-open-${i}`, jiraKey: `AB-${i + 3}`, epicKey: "EPIC-1", category: `category:${id}`, issueIds: [], status: "open", cycleId: "cycle-1" })),
      ],
      issueRows: [],
      ticketUpdates: [],
      issueUpdates: [],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    const result = await triageFromReports({ cycleId: "cycle-1", epicKey: "EPIC-1" });

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.findExisting).not.toHaveBeenCalled();
    expect(trackerMock.updateTicket).toHaveBeenCalledTimes(3);
    expect(state.ticketRows).toHaveLength(5);
    for (let i = 0; i < 3; i++) {
      expect(state.ticketRows.find((r) => r.id === `t-open-${i}`)).toMatchObject({ status: "open", issueIds: [expect.any(String)] });
    }
    expect(state.ticketRows.filter((r) => r.status === "done").map((r) => r.id)).toEqual(["t-done-1", "t-done-2"]);
    expect(result.dbSync.ticketsCreated).toBe(0);
  });

  it("dry run writes nothing and calls no tracker mutation", async () => {
    const state: FakeState = { ticketRows: [], issueRows: [], ticketUpdates: [], issueUpdates: [] };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(state) }));

    const { triageFromReports } = await import("./triage-from-reports.js");
    await triageFromReports({ cycleId: "c1", dryRun: true });

    expect(trackerMock.createTicket).not.toHaveBeenCalled();
    expect(trackerMock.ensureEpic).not.toHaveBeenCalled();
    expect(state.ticketRows).toHaveLength(0);
    expect(state.issueRows).toHaveLength(0);
  });
});
