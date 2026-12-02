import { describe, expect, it, vi, beforeEach } from "vitest";
import { makeFakeDb } from "../test-support/fake-step-db.js";

process.env.NODE_RETRY_DELAY_MS = "0";
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
let fake = makeFakeDb();
vi.mock("../db/client.js", () => ({ db: new Proxy({}, { get: (_t, k) => (fake.db as any)[k] }) }));

const apiError = (status: number, message: string) => Object.assign(new Error(message), { status });
type S = { cycleId: string; openTicketIds?: string[]; currentTicketIndex?: number };

beforeEach(() => {
  fake = makeFakeDb();
});

describe("withNodeFailureRecording step rows", () => {
  it("node wrapper records one step per attempt (retried then success)", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const fn = vi.fn().mockRejectedValueOnce(apiError(529, "overloaded")).mockResolvedValueOnce({});
    await withNodeFailureRecording<S>("triage", (s) => s.cycleId, fn)({ cycleId: "c1" });

    const steps = fake.state.inserts.filter((i) => i.table === "cycle_steps");
    expect(steps.map((s) => [s.values.node, s.values.agent, s.values.attempt, s.values.ticketId])).toEqual([
      ["triage", "triage", 1, null],
      ["triage", "triage", 2, null],
    ]);
    const finals = fake.state.updates.filter((u) => u.table === "cycle_steps").map((u) => u.values.status);
    expect(finals).toEqual(["retried", "success"]);
  });

  it("final failure is recorded as failed", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const node = withNodeFailureRecording<S>("release", (s) => s.cycleId, vi.fn().mockRejectedValue(apiError(503, "down")), { retry: false });
    await expect(node({ cycleId: "c1" })).rejects.toThrow("down");
    const finals = fake.state.updates.filter((u) => u.table === "cycle_steps").map((u) => u.values);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ status: "failed", errorCategory: "transient" });
  });

  it("fixNext creates a ticket-scoped step", async () => {
    const { withNodeFailureRecording } = await import("./node-failure.js");
    const node = withNodeFailureRecording<S>("fixNext", (s) => s.cycleId, async () => ({}), {
      retry: false,
      ticketIdOf: (s) => s.openTicketIds?.[s.currentTicketIndex ?? 0],
    });
    await node({ cycleId: "c1", openTicketIds: ["ta", "tb"], currentTicketIndex: 1 });
    expect(fake.state.inserts[0].values).toMatchObject({ node: "fixNext", agent: "developer", ticketId: "tb" });
  });
});
