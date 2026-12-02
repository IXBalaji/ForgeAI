import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("dotenv/config", () => ({}));

const TICKETS = { __name: "tickets", jiraKey: "jiraKey" };
const ISSUES = { __name: "issues", fingerprint: "fingerprint" };
const SCAN_RUNS = { __name: "scan_runs" };
const CYCLES = { __name: "iteration_cycles", id: "id" };
const HISTORY = { __name: "ticket_status_history" };

vi.mock("../db/schema.js", () => ({ scanRuns: SCAN_RUNS, issues: ISSUES, tickets: TICKETS, iterationCycles: CYCLES, ticketStatusHistory: HISTORY }));
vi.mock("./categorize.js", () => ({ categorize: (r: string) => `category:${r}` }));
vi.mock("../observability/agent-tracing.js", () => ({ runAgentTrace: (_n: string, fn: () => any) => fn() }));
vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown) => (row: any) => row[col] === val,
}));

describe("syncJiraTickets — cycle label", () => {
  let inserted: any[];
  let history: any[];
  let cycleRows: any[];
  let trackerIssues: any[];

  beforeEach(() => {
    vi.resetModules();
    inserted = [];
    history = [];
    cycleRows = [{ id: "c1" }];
    const md = "## Affected Elements\n### /login\n| Selector | HTML |\n| --- | --- |\n| button.x | <b/> |\n---\n## Reference\n- Rule: button-name";
    trackerIssues = [];
    const mk = (key: string, labels: string[]) => ({ key, summary: "S (button-name)", descriptionMarkdown: md, labels, parentKey: null });
    trackerIssues.push(mk("AB-1", ["accessibility", "cycle-c1"]), mk("AB-2", ["accessibility"]), mk("AB-3", ["accessibility", "cycle-gone"]));
    vi.doMock("../integrations/tracker/factory.js", () => ({
      getTrackerProvider: () => ({ search: vi.fn().mockResolvedValue(trackerIssues) }),
    }));
    vi.doMock("../db/client.js", () => ({
      db: {
        select: () => ({
          from: (table: any) => ({
            where: (pred: any) => {
              const rows = table === CYCLES ? cycleRows : [];
              const res = rows.filter(pred);
              return Object.assign(Promise.resolve(res), { limit: () => Promise.resolve(res) });
            },
          }),
        }),
        insert: (table: any) => ({
          values: (v: any) => {
            if (table === SCAN_RUNS) return { returning: () => Promise.resolve([{ id: "run-1" }]) };
            if (table === ISSUES) return { onConflictDoNothing: () => ({ returning: () => Promise.resolve([{ id: `i-${v.selector}` }]) }) };
            if (table === HISTORY) {
              history.push(v);
              return Promise.resolve();
            }
            inserted.push(v);
            return Object.assign(Promise.resolve(), { returning: () => Promise.resolve([{ id: `t-${v.jiraKey}` }]) });
          },
        }),
      },
    }));
  });

  it("sets cycleId from cycle-<id> label, null otherwise", async () => {
    const { syncJiraTickets } = await import("./jira-scanner.js");
    const result = await syncJiraTickets({});

    expect(result.synced).toBe(3);
    const byKey = Object.fromEntries(inserted.map((t) => [t.jiraKey, t.cycleId]));
    expect(byKey["AB-1"]).toBe("c1");
    expect(byKey["AB-2"]).toBeNull();
    // label names a cycle that does not exist -> null (FK would otherwise fail)
    expect(byKey["AB-3"]).toBeNull();
  });

  it("records a creation history row (null -> open, actor orchestrator) for each synced ticket", async () => {
    const { syncJiraTickets } = await import("./jira-scanner.js");
    await syncJiraTickets({});
    expect(history).toHaveLength(3);
    expect(history).toContainEqual({ ticketId: "t-AB-1", cycleId: "c1", fromStatus: null, toStatus: "open", actor: "orchestrator", note: "created" });
    expect(history.every((h) => h.fromStatus === null && h.toStatus === "open")).toBe(true);
  });
});
