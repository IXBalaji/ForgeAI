import { describe, expect, it } from "vitest";
import * as web from "./cycle-state";
import * as orchestrator from "../../src/orchestrator/cycle-state";

function row(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    mode: "full",
    epicKey: "EP" as string | null,
    startedAt: new Date("2026-12-01T10:00:00Z"),
    endedAt: null as Date | null,
    failedNode: null as string | null,
    errorCategory: null as string | null,
    ...overrides,
  };
}

const ENDED = new Date("2026-12-01T12:00:00Z");
const t = (h: number) => new Date(`2026-12-01T${String(h).padStart(2, "0")}:00:00Z`);

/** Each case: rows + ticket counts → expected { incomplete, ghosts, superseded } ids. */
const CASES: Array<{
  name: string;
  rows: ReturnType<typeof row>[];
  tickets?: Record<string, number>;
  exclude?: string;
  expected: { incomplete: string | null; ghosts: string[]; superseded: string[] };
}> = [
  { name: "stalled with epic", rows: [row("a")], expected: { incomplete: "a", ghosts: [], superseded: [] } },
  { name: "failed ended", rows: [row("a", { endedAt: ENDED, failedNode: "fixNext", errorCategory: "transient" })], expected: { incomplete: "a", ghosts: [], superseded: [] } },
  { name: "completed", rows: [row("a", { endedAt: ENDED })], expected: { incomplete: null, ghosts: [], superseded: [] } },
  { name: "abandoned", rows: [row("a", { endedAt: ENDED, failedNode: "x", errorCategory: "abandoned" })], expected: { incomplete: null, ghosts: [], superseded: [] } },
  { name: "ghost (no epic, no tickets)", rows: [row("g", { epicKey: null })], expected: { incomplete: null, ghosts: ["g"], superseded: [] } },
  { name: "no epic but tickets is not a ghost", rows: [row("a", { epicKey: null })], tickets: { a: 3 }, expected: { incomplete: "a", ghosts: [], superseded: [] } },
  { name: "unended scan/triage rows are ghosts", rows: [row("s", { mode: "scan" }), row("tr", { mode: "triage" })], expected: { incomplete: null, ghosts: ["s", "tr"], superseded: [] } },
  {
    name: "completed latest supersedes older failed",
    rows: [row("old", { startedAt: t(8), endedAt: t(9), failedNode: "triage", errorCategory: "transient" }), row("new", { startedAt: t(10), endedAt: ENDED })],
    expected: { incomplete: null, ghosts: [], superseded: [] },
  },
  {
    name: "older unended cycle is superseded by the latest",
    rows: [row("old", { startedAt: t(8) }), row("new", { startedAt: t(10) })],
    expected: { incomplete: "new", ghosts: [], superseded: ["old"] },
  },
  {
    name: "ghost newer than the real incomplete one",
    rows: [row("real", { startedAt: t(8) }), row("g", { startedAt: t(9), epicKey: null })],
    expected: { incomplete: "real", ghosts: ["g"], superseded: [] },
  },
  {
    name: "excluded row is ignored",
    rows: [row("old", { startedAt: t(8) }), row("mine", { startedAt: t(9), epicKey: null })],
    exclude: "mine",
    expected: { incomplete: "old", ghosts: [], superseded: [] },
  },
];

describe("classifyCycles — src and web copies agree", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const counts = new Map(Object.entries(c.tickets ?? {}));
      for (const impl of [orchestrator, web]) {
        const res = impl.classifyCycles(c.rows.map((r) => ({ ...r })), counts, { excludeCycleId: c.exclude });
        expect({
          incomplete: res.incomplete?.id ?? null,
          ghosts: res.ghosts.map((r) => r.id).sort(),
          superseded: res.superseded.map((r) => r.id).sort(),
        }).toEqual(c.expected);
      }
    });
  }
});

describe("deriveCycleState / isAbandonedCycle — src and web copies agree", () => {
  const table: Array<[string, ReturnType<typeof row>, string]> = [
    ["abandoned wins over failed", row("a", { endedAt: ENDED, failedNode: "fixNext", errorCategory: "abandoned" }), "abandoned"],
    ["abandoned stalled (no failed node)", row("a", { endedAt: ENDED, errorCategory: "abandoned" }), "abandoned"],
    ["endedAt set + failedNode null = completed", row("a", { endedAt: ENDED }), "completed"],
    ["failedNode set and not abandoned = failed", row("a", { endedAt: ENDED, failedNode: "triage", errorCategory: "permanent" }), "failed"],
    ["failed but never ended = failed", row("a", { failedNode: "process_stalled", errorCategory: "transient" }), "failed"],
    ["endedAt null = running", row("a"), "running"],
  ];
  for (const [name, r, expected] of table) {
    it(name, () => {
      expect(orchestrator.deriveCycleState(r)).toBe(expected);
      expect(web.deriveCycleState(r)).toBe(expected);
      expect(orchestrator.isAbandonedCycle(r)).toBe(expected === "abandoned");
      expect(web.isAbandonedCycle(r)).toBe(expected === "abandoned");
    });
  }

  it("shared constants match", () => {
    expect(web.ABANDONED_CATEGORY).toBe(orchestrator.ABANDONED_CATEGORY);
    expect(web.STALLED_NODE).toBe(orchestrator.STALLED_NODE);
    expect(web.STALLED_MESSAGE).toBe(orchestrator.STALLED_MESSAGE);
  });
});

describe("canContinue redacts secrets in its reason (start route incomplete_cycle_blocked)", () => {
  it("sanitizes the interpolated errorMessage", async () => {
    const { canContinue } = await import("./cycle-state");
    const v = canContinue(
      { id: "c1", failedNode: "fix", errorCategory: "permanent", errorMessage: "Bearer abc123SECRET sk-ant-xxxx ghp_abcdefgh12345" },
      {},
    );
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).not.toMatch(/abc123SECRET|sk-ant-xxxx|ghp_abcdefgh12345/);
      expect(v.reason).toContain("[REDACTED]");
    }
  });
});
