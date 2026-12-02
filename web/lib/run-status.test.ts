import { describe, expect, it, vi } from "vitest";
vi.mock("./db", () => ({ db: null, requireDb: () => { throw new Error("no db in unit tests"); } }));
import { parseFailureFromLog, isCycleFailed } from "./run-status";

describe("parseFailureFromLog", () => {
  it("extracts category and reason from the CYCLE_FAILED sentinel line", () => {
    const lines = [
      "[orchestrate] Starting pipeline",
      "CYCLE_FAILED: jira-auth | Jira API token is invalid or expired (HTTP 401 on /rest/api/3/issue/PROJ-1). Update JIRA_API_TOKEN and retry.",
    ];
    expect(parseFailureFromLog(lines)).toEqual({
      failureCategory: "jira-auth",
      failureReason: "Jira API token is invalid or expired (HTTP 401 on /rest/api/3/issue/PROJ-1). Update JIRA_API_TOKEN and retry.",
    });
  });

  it("returns nulls when no sentinel line is present", () => {
    expect(parseFailureFromLog(["[orchestrate] Starting pipeline"])).toEqual({
      failureCategory: null,
      failureReason: null,
    });
  });

  it("picks the last sentinel line, ignoring an earlier decoy containing similar text", () => {
    const lines = [
      'CYCLE_FAILED: release | earlier text that a retried step logged: "CYCLE_FAILED: internal | stale decoy"',
      "CYCLE_FAILED: config | PROJECT_KEY is not set.",
    ];
    expect(parseFailureFromLog(lines)).toEqual({
      failureCategory: "config",
      failureReason: "PROJECT_KEY is not set.",
    });
  });
});

describe("isCycleFailed", () => {
  it("is true when a failure category was parsed from the log, even with exitCode 0", () => {
    // The web app's status route cannot capture the orchestrator child process's
    // real exit code (see status/route.ts's comment) — it hardcodes exitCode to 0
    // whenever the process is no longer alive. Without the sentinel-derived
    // category, a crashed-but-closed cycle would render as "Complete".
    expect(isCycleFailed(0, "config")).toBe(true);
  });

  it("is true when the exit code is a nonzero number, even with no failure category", () => {
    expect(isCycleFailed(1, null)).toBe(true);
  });

  it("is false when there is no failure category and the exit code is 0 or null", () => {
    expect(isCycleFailed(0, null)).toBe(false);
    expect(isCycleFailed(null, null)).toBe(false);
  });
});

describe("cycleTicketsCondition", () => {
  it("filters tickets by cycle_id only (no createdAt/epic heuristic)", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { cycleTicketsCondition } = await import("./run-status");
    const query = new PgDialect().sqlToQuery(cycleTicketsCondition("cycle-1")!);
    expect(query.sql).toBe('"tickets"."cycle_id" = $1');
    expect(query.params).toEqual(["cycle-1"]);
  });
});

describe("status includes failure details from the cycle row", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "c1", mode: "full", startedAt: new Date("2026-01-01T00:00:00Z"), endedAt: new Date("2026-01-01T01:00:00Z"),
    failedNode: "fix", errorCategory: "permanent", errorMessage: "bad token Bearer abc.def", errorRequestId: "req_1",
    failedAt: new Date("2026-01-01T00:59:00Z"), ...over,
  });

  async function statusFor(rows: Array<Record<string, unknown>>) {
    vi.resetModules();
    vi.doMock("./db", () => {
      const chain: Record<string, unknown> = {};
      for (const m of ["select", "from", "where", "orderBy", "limit"]) chain[m] = () => chain;
      chain.then = (resolve: (v: unknown) => unknown) => resolve(rows);
      return { db: chain, requireDb: () => chain };
    });
    const { deriveRunStatus } = await import("./run-status");
    return deriveRunStatus("c1", [], false, 0);
  }

  it("exposes failure (message sanitized) and cycleState", async () => {
    const s = await statusFor([row()]);
    expect(s.cycleState).toBe("failed");
    expect(s.failure).toEqual({
      node: "fix", category: "permanent", message: "bad token [REDACTED]", requestId: "req_1",
      failedAt: "2026-01-01T00:59:00.000Z",
    });
  });

  it("failure is null without a failedNode", async () => {
    const s = await statusFor([row({ failedNode: null, errorCategory: null, errorMessage: null, errorRequestId: null, failedAt: null })]);
    expect(s.failure).toBeNull();
    expect(s.cycleState).toBe("completed");
  });

  it("abandoned cycles show failure null and cycleState abandoned", async () => {
    const s = await statusFor([row({ errorCategory: "abandoned" })]);
    expect(s.failure).toBeNull();
    expect(s.cycleState).toBe("abandoned");
  });
});
