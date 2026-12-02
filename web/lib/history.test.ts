import { beforeEach, describe, expect, it, vi } from "vitest";

type Pred = (row: any) => boolean;

const state = vi.hoisted(() => ({ rows: {} as Record<string, any[]> }));

vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  inArray: (col: string, vals: unknown[]): Pred => (row) => vals.includes(row[col]),
  desc: (col: string) => ({ dir: "desc", col }),
  asc: (col: string) => ({ dir: "asc", col }),
}));
vi.mock("./schema", () => {
  const t = (name: string, cols: string[]) => ({ __name: name, ...Object.fromEntries(cols.map((c) => [c, c])) });
  return {
    iterationCycles: t("iteration_cycles", ["id", "startedAt"]),
    cycleSteps: t("cycle_steps", ["id", "cycleId", "startedAt"]),
    tickets: t("tickets", ["id", "cycleId", "createdAt"]),
    ticketStatusHistory: t("ticket_status_history", ["id", "ticketId", "at"]),
  };
});
vi.mock("./db", () => {
  const query = (table: any, pred?: Pred) => {
    let result = (state.rows[table.__name] ?? []).filter((r) => (pred ? pred(r) : true));
    const chain: any = {
      where: (p: Pred) => query(table, p),
      orderBy: (o: { dir: string; col: string }) => {
        result = [...result].sort((a, b) => (o.dir === "desc" ? -1 : 1) * (a[o.col].getTime() - b[o.col].getTime()));
        return chain;
      },
      limit: async (n: number) => result.slice(0, n),
      then: (res: any, rej: any) => Promise.resolve(result).then(res, rej),
    };
    return chain;
  };
  const db = { select: () => ({ from: (table: any) => query(table) }) };
  return { db, requireDb: () => db };
});

import { getCycleHistory, listCycles } from "./history";

const d = (sec: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + sec * 1000);
const cycle = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  cycleNumber: 1,
  mode: "full",
  epicKey: "EP-1",
  startedAt: d(0),
  endedAt: null,
  failedNode: null,
  errorCategory: null,
  errorMessage: null,
  errorRequestId: null,
  failedAt: null,
  ...over,
});
const stepRow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  cycleId: "c1",
  agent: "developer",
  node: "fixNext",
  ticketId: null,
  status: "success",
  attempt: 1,
  startedAt: d(0),
  endedAt: d(5),
  errorCategory: null,
  errorMessage: null,
  requestId: null,
  model: null,
  inputTokens: null,
  outputTokens: null,
  branch: null,
  ...over,
});

beforeEach(() => {
  state.rows = { iteration_cycles: [], cycle_steps: [], tickets: [], ticket_status_history: [] };
});

describe("listCycles", () => {
  it("derives state running/completed/failed/abandoned and counts tickets by status", async () => {
    state.rows.iteration_cycles = [
      cycle("run", { startedAt: d(40) }),
      cycle("ok", { startedAt: d(30), endedAt: d(35) }),
      cycle("bad", { startedAt: d(20), endedAt: d(25), failedNode: "fixNext", errorCategory: "transient", errorMessage: "boom" }),
      cycle("ab", { startedAt: d(10), endedAt: d(15), failedNode: "fixNext", errorCategory: "abandoned" }),
    ];
    state.rows.tickets = [
      { id: "t1", cycleId: "run", status: "open", createdAt: d(1) },
      { id: "t2", cycleId: "run", status: "done", createdAt: d(1) },
      { id: "t3", cycleId: "run", status: "open", createdAt: d(1) },
    ];
    const list = await listCycles();
    expect(list.map((c) => [c.id, c.state])).toEqual([
      ["run", "running"],
      ["ok", "completed"],
      ["bad", "failed"],
      ["ab", "abandoned"],
    ]);
    expect(list[0].ticketCounts).toEqual({ open: 2, done: 1 });
    expect(list[0].ticketTotal).toBe(3);
    expect(list[1].ticketCounts).toEqual({});
    expect(list[0].startedAt).toBe(d(40).toISOString());
  });

  it("honours the limit", async () => {
    state.rows.iteration_cycles = [cycle("a", { startedAt: d(2) }), cycle("b", { startedAt: d(1) })];
    expect((await listCycles(1)).map((c) => c.id)).toEqual(["a"]);
  });
});

describe("getCycleHistory", () => {
  it("returns null for an unknown or invalid cycle id", async () => {
    expect(await getCycleHistory("nope")).toBeNull();
    expect(await getCycleHistory("bad id; drop")).toBeNull();
    expect(await getCycleHistory("")).toBeNull();
  });

  it("groups transitions per ticket in time order with the creation row first", async () => {
    state.rows.iteration_cycles = [cycle("c1")];
    state.rows.tickets = [
      { id: "t1", jiraKey: "A11Y-1", epicKey: "EP-1", category: "forms", issueIds: ["i1", "i2"], status: "done", cycleId: "c1", createdAt: d(1) },
      { id: "t2", jiraKey: "A11Y-2", epicKey: "EP-1", category: "images", issueIds: [], status: "open", cycleId: "c1", createdAt: d(2) },
    ];
    state.rows.ticket_status_history = [
      { id: "h3", ticketId: "t1", cycleId: "c1", fromStatus: "in_review", toStatus: "done", actor: "reviewer", at: d(30), note: null },
      { id: "h1", ticketId: "t1", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "orchestrator", at: d(1), note: "created" },
      { id: "h2", ticketId: "t1", cycleId: "c1", fromStatus: "open", toStatus: "in_progress", actor: "developer", at: d(10), note: null },
      { id: "h4", ticketId: "t2", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "orchestrator", at: d(2), note: null },
    ];
    const h = (await getCycleHistory("c1"))!;
    expect(h.tickets.map((t) => t.ticket.jiraKey)).toEqual(["A11Y-1", "A11Y-2"]);
    expect(h.tickets[0].ticket.issueCount).toBe(2);
    expect(h.tickets[0].transitions.map((t) => t.id)).toEqual(["h1", "h2", "h3"]);
    expect(h.tickets[0].transitions[0].fromStatus).toBeNull();
    expect(h.tickets[1].transitions.map((t) => t.id)).toEqual(["h4"]);
  });

  it("returns steps from before and after a failure in one list ordered by startedAt, with jiraKey joined", async () => {
    state.rows.iteration_cycles = [cycle("c1", { endedAt: d(500) })];
    state.rows.tickets = [{ id: "t1", jiraKey: "A11Y-9", epicKey: "EP-1", category: "forms", issueIds: [], status: "done", cycleId: "c1", createdAt: d(1) }];
    state.rows.cycle_steps = [
      stepRow("after", { startedAt: d(300), endedAt: d(320), ticketId: "t1" }),
      stepRow("before", { startedAt: d(100), endedAt: d(120), status: "failed", errorCategory: "transient", errorMessage: "x", ticketId: "t1" }),
      stepRow("first", { agent: "scan", node: "scan", startedAt: d(0), endedAt: d(50) }),
      stepRow("other-cycle", { cycleId: "c2" }),
    ];
    const h = (await getCycleHistory("c1"))!;
    expect(h.steps.map((s) => s.id)).toEqual(["first", "before", "after"]);
    expect(h.steps[1].jiraKey).toBe("A11Y-9");
    expect(h.steps[0].jiraKey).toBeNull();
    expect(h.steps[1].startedAt).toBe(d(100).toISOString());
  });

  it("returns empty arrays (not an error) for a legacy cycle with no steps, tickets or history", async () => {
    state.rows.iteration_cycles = [cycle("c1", { endedAt: d(5) })];
    const h = (await getCycleHistory("c1"))!;
    expect(h.steps).toEqual([]);
    expect(h.tickets).toEqual([]);
    expect(h.cycle.state).toBe("completed");
  });

  it("sanitizes error messages and notes", async () => {
    state.rows.iteration_cycles = [cycle("c1", { endedAt: d(5), failedNode: "fixNext", errorCategory: "transient", errorMessage: "401 Bearer abc123SECRET" })];
    state.rows.tickets = [{ id: "t1", jiraKey: null, epicKey: null, category: "x", issueIds: [], status: "open", cycleId: "c1", createdAt: d(1) }];
    state.rows.cycle_steps = [stepRow("s", { status: "failed", errorMessage: "failed: Bearer abc123SECRET" })];
    state.rows.ticket_status_history = [{ id: "h", ticketId: "t1", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "o", at: d(1), note: "token ghp_abcdefgh12345" }];
    const h = (await getCycleHistory("c1"))!;
    const json = JSON.stringify(h);
    expect(json).not.toContain("abc123SECRET");
    expect(json).not.toContain("ghp_abcdefgh12345");
    expect(h.steps[0].errorMessage).toContain("[REDACTED]");
    expect(h.cycle.failure?.message).toContain("[REDACTED]");
  });
});
