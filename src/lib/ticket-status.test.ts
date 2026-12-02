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
