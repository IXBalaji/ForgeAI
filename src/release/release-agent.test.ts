import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("../db/client.js", () => ({ db: {} }));
// Column references are plain strings so the fake drizzle operators below can
// evaluate conditions against in-memory rows.
vi.mock("../db/schema.js", () => ({
  tickets: { __name: "tickets", id: "id", status: "status", cycleId: "cycleId", epicKey: "epicKey" },
  iterationCycles: { __name: "iteration_cycles", id: "id" },
  fixAttempts: { __name: "fix_attempts", id: "id", ticketId: "ticketId" },
  reviewResults: { __name: "review_results", fixAttemptId: "fixAttemptId", createdAt: "createdAt" },
  deployments: { __name: "deployments", deployedAt: "deployedAt" },
  reportsGenerated: { __name: "reports_generated", cycleId: "cycleId", type: "type" },
}));
type Pred = (row: any) => boolean;
vi.mock("drizzle-orm", () => ({
  eq: (col: string, val: unknown): Pred => (row) => row[col] === val,
  gte: (col: string, val: any): Pred => (row) => row[col] >= val,
  inArray: (col: string, vals: unknown[]): Pred => (row) => vals.includes(row[col]),
  and: (...preds: Array<Pred | undefined>): Pred => (row) => preds.every((p) => !p || p(row)),
  desc: (col: string) => col,
}));
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/notify.js", () => ({ notifySlack: vi.fn() }));
vi.mock("../lib/audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../integrations/email.js", () => ({ sendEmail: vi.fn() }));
vi.mock("../integrations/report-template.js", () => ({
  renderPostProcessEmailHtml: vi.fn(),
  renderPostProcessEmailText: vi.fn(),
}));
vi.mock("./final-report.js", () => ({ generateFinalReport: vi.fn() }));
vi.mock("../lib/config.js", () => ({ LABEL_PREFIX: "TEST" }));
vi.mock("../integrations/vcs/factory.js", () => ({ getVcsProvider: () => ({ createPullRequest: vi.fn() }) }));

describe("createReleasePr", () => {
  it("wraps a createPullRequest rejection in a ReleaseError with a clear message", async () => {
    const { createReleasePr, ReleaseError } = await import("./release-agent.js");
    const vcs = { createPullRequest: vi.fn().mockRejectedValue(new Error("422 Validation Failed")) } as any;

    await expect(createReleasePr(vcs, "qa", "main", "title", "body")).rejects.toThrow(ReleaseError);
    await expect(createReleasePr(vcs, "qa", "main", "title", "body")).rejects.toThrow(/Pull request could not be created/);
  });

  it("returns the PR ref on success", async () => {
    const { createReleasePr } = await import("./release-agent.js");
    const vcs = { createPullRequest: vi.fn().mockResolvedValue({ number: 5, htmlUrl: "https://x/5" }) } as any;
    const result = await createReleasePr(vcs, "qa", "main", "title", "body");
    expect(result).toEqual({ number: 5, htmlUrl: "https://x/5" });
  });
});

describe("runReleaseAgent cycle scoping", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function buildFakeDb(rows: Record<string, any[]>) {
    const chain = (list: any[]) =>
      Object.assign(Promise.resolve(list), {
        orderBy: () => chain(list),
        limit: (n: number) => chain(list.slice(0, n)),
      });
    return {
      select: () => ({
        from: (table: any) => ({
          where: (pred?: Pred) => chain((rows[table.__name] ?? []).filter((r) => (pred ? pred(r) : true))),
        }),
      }),
    };
  }

  it("release report lists only this cycle's tickets", async () => {
    const startedAt = new Date("2026-12-01T00:00:00Z");
    const rows = {
      iteration_cycles: [{ id: "cycle-1", epicKey: "EPIC-1", startedAt }],
      tickets: [
        { id: "mine-done", cycleId: "cycle-1", status: "done", epicKey: "EPIC-1", jiraKey: "A-1", issueIds: [] },
        { id: "mine-flagged", cycleId: "cycle-1", status: "flagged", epicKey: "EPIC-1", jiraKey: "A-2", issueIds: [] },
        // Another cycle's ticket that happens to share the epic (pre-cycle_id
        // behaviour reassigned epicKey on reuse) — must not be reported.
        { id: "other-done", cycleId: "cycle-0", status: "done", epicKey: "EPIC-1", jiraKey: "A-3", issueIds: [] },
        { id: "legacy-parked", cycleId: null, status: "parked", epicKey: "EPIC-1", jiraKey: "A-4", issueIds: [] },
      ],
      fix_attempts: [],
      deployments: [],
      // Email already sent → runReleaseAgent returns the report without
      // regenerating the final report file or re-sending.
      reports_generated: [{ cycleId: "cycle-1", type: "post_process_email" }],
    };
    vi.doMock("../db/client.js", () => ({ db: buildFakeDb(rows) }));
    vi.doMock("../integrations/vcs/factory.js", () => ({
      getVcsProvider: () => ({ findOpenPullRequest: vi.fn().mockResolvedValue({ number: 7, htmlUrl: "https://x/7" }) }),
    }));
    const { runReleaseAgent } = await import("./release-agent.js");
    const { notifySlack } = await import("../lib/notify.js");

    const report = await runReleaseAgent("cycle-1");

    expect(report.fixedTicketIds).toEqual(["mine-done"]);
    expect(report.parkedTicketIds).toEqual([]);
    expect(report.flaggedTicketIds).toEqual(["mine-flagged"]);
    expect(notifySlack).toHaveBeenCalledWith(expect.stringContaining("1 fixed, 0 parked, 1 flagged"));
  });
});
