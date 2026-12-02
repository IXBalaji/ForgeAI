import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  active: false as boolean | "stalled",
  activeCycle: "other",
  spawn: vi.fn(),
  clear: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.from = () => chain;
  chain.where = () => Promise.resolve(state.rows);
  return { db: chain, requireDb: () => chain };
});
vi.mock("@/lib/run-registry", () => ({
  getActiveRun: async () => ({ active: state.active, cycleId: state.activeCycle, startedAt: "t" }),
  clearActiveRun: (...a: unknown[]) => state.clear(...a),
}));
vi.mock("@/lib/process-runner", () => ({ spawnOrchestrator: (...a: unknown[]) => state.spawn(...a) }));

import { POST } from "./route";

const ctx = (cycleId: string) => ({ params: Promise.resolve({ cycleId }) });
const req = (body?: string) => new Request("http://x/api/workflow/c1/resume", { method: "POST", body });
const failedRow = (over: Record<string, unknown> = {}) => ({
  id: "c1", failedNode: "fix", errorCategory: "transient", errorMessage: "boom", endedAt: new Date(), ...over,
});

beforeEach(() => {
  state.rows = [failedRow()];
  state.active = false;
  state.spawn.mockReset().mockResolvedValue(4242);
  state.clear.mockReset();
});

describe("POST /api/workflow/:cycleId/resume", () => {
  it("spawns `resume <id>` (no force) for a transient failure and returns 202", async () => {
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toMatchObject({ cycleId: "c1", pid: 4242 });
    expect(typeof body.startedAt).toBe("string");
    expect(state.spawn).toHaveBeenCalledWith("c1", "full", { resume: { force: false } });
  });

  it("409 resume_refused on a permanent error without force; nothing spawned", async () => {
    state.rows = [failedRow({ errorCategory: "permanent" })];
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("resume_refused");
    expect(body.reason).toMatch(/permanent/);
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("redacts secrets in the resume_refused reason", async () => {
    state.rows = [failedRow({ errorCategory: "permanent", errorMessage: "bad Bearer abc123SECRET sk-ant-xxxx ghp_abcdefgh12345" })];
    const body = await (await POST(req("{}"), ctx("c1"))).json();
    expect(body.reason).not.toMatch(/abc123SECRET|sk-ant-xxxx|ghp_abcdefgh12345/);
    expect(body.reason).toContain("[REDACTED]");
  });

  it("202 and spawns with force for a permanent error when force is true", async () => {
    state.rows = [failedRow({ errorCategory: "permanent" })];
    const res = await POST(req(JSON.stringify({ force: true, junk: 1 })), ctx("c1"));
    expect(res.status).toBe(202);
    expect(state.spawn).toHaveBeenCalledWith("c1", "full", { resume: { force: true } });
  });

  it("treats invalid JSON as {} and non-boolean force as false", async () => {
    state.rows = [failedRow({ errorCategory: "permanent" })];
    expect((await POST(req("not json"), ctx("c1"))).status).toBe(409);
    expect((await POST(req(JSON.stringify({ force: "yes" })), ctx("c1"))).status).toBe(409);
  });

  it("409 already_running when the run lock is held", async () => {
    state.active = true;
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "already_running", cycleId: "other" });
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("409 already_running for a registered run in the spawn window (lock free, run registered)", async () => {
    state.active = true; // getActiveRun reports a live registered spawn even though the advisory lock is free
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("already_running");
    expect(state.spawn).not.toHaveBeenCalled();
    expect(state.clear).not.toHaveBeenCalled();
  });

  it("clears the lock file of a stalled registration, then continues", async () => {
    state.active = "stalled";
    const res = await POST(req("{}"), ctx("c1"));
    expect(state.clear).toHaveBeenCalledWith("other");
    expect(res.status).toBe(202);
  });

  it("404 for an unknown cycle", async () => {
    state.rows = [];
    expect((await POST(req("{}"), ctx("nope"))).status).toBe(404);
  });

  it("409 for an abandoned cycle, even with force", async () => {
    state.rows = [failedRow({ errorCategory: "abandoned" })];
    const res = await POST(req(JSON.stringify({ force: true })), ctx("c1"));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("resume_refused");
    expect(state.spawn).not.toHaveBeenCalled();
  });

  it("409 for a completed cycle (no failure recorded)", async () => {
    state.rows = [failedRow({ failedNode: null, errorCategory: null })];
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toMatch(/completed normally/);
  });

  it("400 for a malformed cycle id", async () => {
    expect((await POST(req("{}"), ctx("../etc"))).status).toBe(400);
  });

  it("500 and clears the active run when the spawn fails", async () => {
    state.spawn.mockRejectedValue(new Error("no pid"));
    const res = await POST(req("{}"), ctx("c1"));
    expect(res.status).toBe(500);
    expect(state.clear).toHaveBeenCalledWith("c1");
  });
});
