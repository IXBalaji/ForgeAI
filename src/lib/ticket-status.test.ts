import { describe, expect, it, vi, beforeEach } from "vitest";
import { makeFakeDb } from "../test-support/fake-step-db.js";

const logWarn = vi.fn();
vi.mock("./logger.js", () => ({ logger: { info: vi.fn(), warn: (...a: unknown[]) => logWarn(...a), error: vi.fn() } }));
let fake = makeFakeDb();
vi.mock("../db/client.js", () => ({ db: new Proxy({}, { get: (_t, k) => (fake.db as any)[k] }) }));

beforeEach(() => {
  vi.clearAllMocks();
  fake = makeFakeDb({ selectRows: { tickets: [{ id: "t1", status: "open", cycleId: "c1" }] } });
});

describe("setTicketStatus", () => {
  it("setTicketStatus writes history from->to with actor and applies extraFields", async () => {
    const { setTicketStatus } = await import("./ticket-status.js");
    await setTicketStatus("t1", "in_progress", "orchestrator", "branch prepared", { issueIds: ["i1"] });
    expect(fake.state.updates).toEqual([{ table: "tickets", values: { issueIds: ["i1"], status: "in_progress" } }]);
    expect(fake.state.inserts).toEqual([
      {
        table: "ticket_status_history",
        values: { ticketId: "t1", cycleId: "c1", fromStatus: "open", toStatus: "in_progress", actor: "orchestrator", note: "branch prepared" },
      },
    ]);
  });

  it("skips history when from === to but still applies extraFields", async () => {
    const { setTicketStatus } = await import("./ticket-status.js");
    await setTicketStatus("t1", "open", "triage", undefined, { issueIds: ["i2"] });
    expect(fake.state.updates[0].values).toEqual({ issueIds: ["i2"], status: "open" });
    expect(fake.state.inserts).toHaveLength(0);
  });

  it("still updates the status when the history insert throws", async () => {
    fake.state.failInsertFor.add("ticket_status_history");
    const { setTicketStatus } = await import("./ticket-status.js");
    await expect(setTicketStatus("t1", "done", "deploy")).resolves.toBeUndefined();
    expect(fake.state.updates[0].values).toMatchObject({ status: "done" });
    expect(logWarn).toHaveBeenCalled();
  });

  it("setTicketsStatus updates every id", async () => {
    const { setTicketsStatus } = await import("./ticket-status.js");
    await setTicketsStatus(["t1", "t1"], "parked", "reviewer");
    expect(fake.state.updates).toHaveLength(2);
  });
});

describe("ticket creation history", () => {
  it("recordTicketCreated writes a null -> open row and never throws", async () => {
    const { recordTicketCreated } = await import("./ticket-status.js");
    await recordTicketCreated("t9", "c1", "triage");
    expect(fake.state.inserts).toEqual([
      { table: "ticket_status_history", values: { ticketId: "t9", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "triage", note: "created" } },
    ]);
    fake.state.failInsertFor.add("ticket_status_history");
    await expect(recordTicketCreated("t9", "c1", "triage")).resolves.toBeUndefined();
    expect(logWarn).toHaveBeenCalled();
  });

  it("insertTicket inserts the row, then records creation using the returned id", async () => {
    const calls: any[] = [];
    const db = {
      insert: (table: any) => ({
        values: (v: any) => {
          calls.push(v);
          return Object.assign(Promise.resolve(), { returning: () => Promise.resolve([{ id: "new-1" }]) });
        },
      }),
    };
    fake = { db, state: fake.state } as any;
    const { insertTicket } = await import("./ticket-status.js");
    await insertTicket({ category: "c", cycleId: "c1", status: "open" } as any, "orchestrator");
    expect(calls[0]).toMatchObject({ category: "c", status: "open" });
    expect(calls[1]).toMatchObject({ ticketId: "new-1", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "orchestrator", note: "created" });
  });

  it("insertTicket tolerates a db that returns no row (no history, no throw)", async () => {
    const { insertTicket } = await import("./ticket-status.js");
    await expect(insertTicket({ category: "c", cycleId: null } as any, "triage")).resolves.toBeUndefined();
    expect(fake.state.inserts).toHaveLength(1); // only the ticket insert
    expect(fake.state.inserts[0].table).toBe("tickets");
  });
});
