import { describe, expect, it, vi, beforeEach } from "vitest";
import { makeFakeDb } from "../test-support/fake-step-db.js";

const logWarn = vi.fn();
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: (...a: unknown[]) => logWarn(...a), error: vi.fn() },
}));
let fake = makeFakeDb();
vi.mock("../db/client.js", () => ({
  db: new Proxy({}, { get: (_t, k) => (fake.db as any)[k] }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  fake = makeFakeDb();
});

describe("startStep / finish", () => {
  it("startStep/finish writes a row with timings and status", async () => {
    const { startStep } = await import("./step-tracking.js");
    const step = await startStep({ cycleId: "c1", agent: "developer", node: "fixNext", ticketId: "t1", attempt: 2, branch: "b" });
    expect(fake.state.inserts).toHaveLength(1);
    expect(fake.state.inserts[0]).toMatchObject({
      table: "cycle_steps",
      values: { id: step.id, cycleId: "c1", agent: "developer", node: "fixNext", ticketId: "t1", attempt: 2, status: "running", branch: "b" },
    });
    expect(fake.state.inserts[0].values.startedAt).toBeInstanceOf(Date);

    await step.finish({ status: "success", model: "m", inputTokens: 3, outputTokens: 4 });
    expect(fake.state.updates[0].values).toMatchObject({ status: "success", model: "m", inputTokens: 3, outputTokens: 4 });
    expect(fake.state.updates[0].values.endedAt).toBeInstanceOf(Date);
  });

  it("failed finish stores redacted error, category, request id", async () => {
    const { startStep } = await import("./step-tracking.js");
    const step = await startStep({ cycleId: "c1", agent: "scan", node: "scan" });
    await step.finish({
      status: "failed",
      error: { kind: "permanent", retryable: false, requestId: "req_1", message: "bad key sk-ant-abcdef1234567890 " + "x".repeat(900) },
    });
    const v = fake.state.updates[0].values;
    expect(v.status).toBe("failed");
    expect(v.errorCategory).toBe("permanent");
    expect(v.requestId).toBe("req_1");
    expect(v.errorMessage).not.toContain("sk-ant-abcdef1234567890");
    expect(v.errorMessage.length).toBeLessThanOrEqual(500);
  });

  it("a DB error inside startStep does not throw and returns a no-op handle", async () => {
    fake.state.failInsertFor.add("cycle_steps");
    const { startStep } = await import("./step-tracking.js");
    const step = await startStep({ cycleId: "c1", agent: "scan", node: "scan" });
    await expect(step.finish({ status: "success" })).resolves.toBeUndefined();
    expect(fake.state.updates).toHaveLength(0);
    expect(logWarn).toHaveBeenCalled();
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain("sk-ant-secret1234567890");
  });

  it("a DB error inside finish does not throw", async () => {
    const { startStep } = await import("./step-tracking.js");
    const step = await startStep({ cycleId: "c1", agent: "scan", node: "scan" });
    fake.state.failUpdateFor.add("cycle_steps");
    await expect(step.finish({ status: "failed" })).resolves.toBeUndefined();
    expect(logWarn).toHaveBeenCalled();
  });

  it("maps graph nodes to agents", async () => {
    const { agentForNode } = await import("./step-tracking.js");
    expect(agentForNode("fixNext")).toBe("developer");
    expect(agentForNode("reviewBranch")).toBe("reviewer");
    expect(agentForNode("mergeBranch")).toBe("deploy");
    expect(agentForNode("cleanup")).toBe("orchestrator");
  });
});
