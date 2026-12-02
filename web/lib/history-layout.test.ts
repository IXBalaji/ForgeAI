import { describe, expect, it } from "vitest";
import {
  axisTicks,
  countTicketsByStatus,
  formatDuration,
  groupTransitions,
  layoutSteps,
  orderLanes,
  resumableStepId,
  stepLabel,
  truncate,
  MIN_BAR_PCT,
} from "./history-layout";
import type { StepRow, TicketRow, TransitionRow } from "./history-types";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();

function step(id: string, over: Partial<StepRow> = {}): StepRow {
  return {
    id,
    cycleId: "c1",
    agent: "developer",
    node: "fixNext",
    ticketId: null,
    jiraKey: null,
    status: "success",
    attempt: 1,
    startedAt: iso(0),
    endedAt: iso(10),
    errorCategory: null,
    errorMessage: null,
    requestId: null,
    model: null,
    inputTokens: null,
    outputTokens: null,
    branch: null,
    ...over,
  };
}

describe("formatDuration", () => {
  it("formats ms into compact units", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(400)).toBe("<1s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(130_000)).toBe("2m 10s");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
    expect(formatDuration(-5)).toBe("0s");
  });
});

describe("orderLanes", () => {
  it("orders known agents first in pipeline order, unknown agents alphabetically after", () => {
    expect(orderLanes(["release", "zeta", "scan", "alpha", "developer", "orchestrator"])).toEqual([
      "scan",
      "developer",
      "release",
      "orchestrator",
      "alpha",
      "zeta",
    ]);
  });
});

describe("layoutSteps", () => {
  it("positions bars in % of the shared axis", () => {
    const l = layoutSteps(
      [step("a", { agent: "scan", startedAt: iso(0), endedAt: iso(50) }), step("b", { startedAt: iso(50), endedAt: iso(100) })],
      { live: false },
    );
    const a = l.bars.find((b) => b.stepId === "a")!;
    const b = l.bars.find((b) => b.stepId === "b")!;
    expect(a.leftPct).toBeCloseTo(0);
    expect(a.widthPct).toBeCloseTo(50);
    expect(b.leftPct).toBeCloseTo(50);
    expect(b.widthPct).toBeCloseTo(50);
    expect(l.totalMs).toBe(100_000);
    expect(l.lanes.map((x) => x.agent)).toEqual(["scan", "developer"]);
  });

  it("keeps zero-duration steps visible with a minimum width inside the axis", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(100) }), step("z", { agent: "scan", startedAt: iso(100), endedAt: iso(100) })],
      { live: false },
    );
    const z = l.bars.find((b) => b.stepId === "z")!;
    expect(z.widthPct).toBeGreaterThanOrEqual(MIN_BAR_PCT);
    expect(z.leftPct + z.widthPct).toBeLessThanOrEqual(100.0001);
  });

  it("handles a single zero-length timeline without dividing by zero", () => {
    const l = layoutSteps([step("a", { startedAt: iso(0), endedAt: iso(0) })], { live: false });
    expect(Number.isFinite(l.bars[0].leftPct)).toBe(true);
    expect(l.bars[0].widthPct).toBeGreaterThanOrEqual(MIN_BAR_PCT);
  });

  it("extends open-ended running bars to now when live", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(20) }), step("r", { status: "running", startedAt: iso(20), endedAt: null })],
      { live: true, now: T0 + 100_000 },
    );
    const r = l.bars.find((b) => b.stepId === "r")!;
    expect(r.open).toBe(true);
    expect(r.leftPct).toBeCloseTo(20);
    expect(r.widthPct).toBeCloseTo(80);
  });

  it("does not extend open steps to now when the cycle is not live", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(20) }), step("r", { status: "running", startedAt: iso(20), endedAt: null })],
      { live: false, now: T0 + 999_000 },
    );
    expect(l.totalMs).toBe(20_000);
  });

  it("stacks overlapping steps in one lane into sub-rows and reuses rows when free", () => {
    const l = layoutSteps(
      [
        step("a", { startedAt: iso(0), endedAt: iso(60) }),
        step("b", { startedAt: iso(30), endedAt: iso(90) }),
        step("c", { startedAt: iso(70), endedAt: iso(100) }),
      ],
      { live: false },
    );
    const row = (id: string) => l.bars.find((b) => b.stepId === id)!.row;
    expect(row("a")).toBe(0);
    expect(row("b")).toBe(1);
    expect(row("c")).toBe(0);
    expect(l.lanes[0].rows).toBe(2);
  });

  it("never overlaps bars on the same row", () => {
    const steps = Array.from({ length: 40 }, (_, i) =>
      step(`s${i}`, { startedAt: iso(i * 3), endedAt: iso(i * 3 + 10) }),
    );
    const l = layoutSteps(steps, { live: false });
    const byRow = new Map<number, typeof l.bars>();
    for (const b of l.bars) byRow.set(b.row, [...(byRow.get(b.row) ?? []), b]);
    for (const bars of byRow.values()) {
      const sorted = [...bars].sort((x, y) => x.leftPct - y.leftPct);
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i].leftPct).toBeGreaterThanOrEqual(sorted[i - 1].leftPct + sorted[i - 1].widthPct - 1e-9);
      }
    }
  });

  it("returns an empty layout for no steps", () => {
    const l = layoutSteps([], { live: false });
    expect(l.bars).toEqual([]);
    expect(l.lanes).toEqual([]);
  });
});

describe("axisTicks", () => {
  it("returns evenly spaced ticks with elapsed labels", () => {
    const t = axisTicks(100_000, 4);
    expect(t.map((x) => x.pct)).toEqual([0, 25, 50, 75, 100]);
    expect(t[2].label).toBe("50s");
  });
});

describe("stepLabel", () => {
  it("builds the accessible name", () => {
    expect(
      stepLabel(step("a", { status: "failed", ticketId: "t", jiraKey: "A11Y-123", startedAt: iso(0), endedAt: iso(130) }), null),
    ).toBe("developer · fixNext · A11Y-123 · failed · 2m 10s");
  });
  it("omits the ticket when not ticket-scoped and says running for open steps", () => {
    expect(stepLabel(step("a", { agent: "scan", node: "scan", status: "running", endedAt: null }), null)).toBe("scan · scan · running");
  });
});

describe("truncate", () => {
  it("truncates long text with an ellipsis", () => {
    expect(truncate("x".repeat(500), 10)).toBe("xxxxxxxxx…");
    expect(truncate("short", 10)).toBe("short");
  });
});

describe("groupTransitions", () => {
  const ticket = (id: string, over: Partial<TicketRow> = {}): TicketRow => ({
    id,
    jiraKey: `A11Y-${id}`,
    epicKey: "EP-1",
    category: "forms",
    status: "done",
    createdAt: iso(0),
    issueCount: 1,
    ...over,
  });
  const tr = (id: string, ticketId: string, from: string | null, to: string, sec: number): TransitionRow => ({
    id,
    ticketId,
    fromStatus: from,
    toStatus: to,
    actor: "orchestrator",
    at: iso(sec),
    note: null,
  });

  it("groups per ticket in time order with the creation row first, even on equal timestamps", () => {
    const g = groupTransitions(
      [ticket("1"), ticket("2")],
      [
        tr("h3", "1", "in_review", "done", 30),
        tr("h2", "1", "open", "in_progress", 10),
        tr("h1", "1", null, "open", 10),
        tr("x1", "2", null, "open", 5),
      ],
    );
    expect(g[0].transitions.map((t) => t.id)).toEqual(["h1", "h2", "h3"]);
    expect(g[1].transitions.map((t) => t.id)).toEqual(["x1"]);
  });

  it("returns tickets without history with an empty transitions array", () => {
    const g = groupTransitions([ticket("1")], []);
    expect(g).toEqual([{ ticket: ticket("1"), transitions: [] }]);
  });
});

describe("countTicketsByStatus", () => {
  it("counts by status", () => {
    expect(countTicketsByStatus([{ status: "open" }, { status: "done" }, { status: "open" }])).toEqual({ open: 2, done: 1 });
  });
});

describe("resumableStepId", () => {
  const failedCycle = {
    state: "failed" as const,
    failure: { node: "fixNext", category: "transient", message: null, requestId: null, failedAt: null },
  };
  it("offers resume only on the latest failed step of a failed cycle", () => {
    const steps = [
      step("old", { status: "failed", startedAt: iso(0) }),
      step("new", { status: "failed", startedAt: iso(50) }),
      step("ok", { status: "success", startedAt: iso(60) }),
    ];
    expect(resumableStepId(failedCycle, steps)).toEqual({ stepId: "new", action: "plain" });
  });
  it("uses force for a permanent failure", () => {
    const c = { ...failedCycle, failure: { ...failedCycle.failure, category: "permanent" } };
    expect(resumableStepId(c, [step("s", { status: "failed" })])).toEqual({ stepId: "s", action: "force" });
  });
  it("never for abandoned, running or completed", () => {
    const steps = [step("s", { status: "failed" })];
    for (const state of ["abandoned", "running", "completed"] as const) {
      expect(resumableStepId({ state, failure: failedCycle.failure }, steps)).toBeNull();
    }
  });
});

describe("layoutSteps - idle gap collapsing", () => {
  const H = 3600;
  it("collapses a 5 h gap into a fixed-width labelled break; both bursts keep usable width", () => {
    const l = layoutSteps(
      [
        step("a", { startedAt: iso(0), endedAt: iso(600) }),
        step("b", { startedAt: iso(600), endedAt: iso(1200) }),
        step("c", { startedAt: iso(1200 + 5 * H), endedAt: iso(1800 + 5 * H) }),
      ],
      { live: false },
    );
    expect(l.breaks).toHaveLength(1);
    expect(l.breaks[0].label).toBe("idle 5h 0m");
    expect(l.breaks[0].widthPct).toBe(3);
    const a = l.bars.find((b) => b.stepId === "a")!;
    const b = l.bars.find((b) => b.stepId === "b")!;
    const c = l.bars.find((b) => b.stepId === "c")!;
    expect(a.widthPct).toBeGreaterThan(20);
    expect(c.widthPct).toBeGreaterThan(20);
    // monotonic: nothing overlaps the break marker, c starts after it
    const br = l.breaks[0];
    expect(b.leftPct + b.widthPct).toBeLessThanOrEqual(br.leftPct + 1e-9);
    expect(c.leftPct).toBeGreaterThanOrEqual(br.leftPct + br.widthPct - 1e-9);
    expect(c.leftPct + c.widthPct).toBeLessThanOrEqual(100.0001);
    // ticks stay monotonic
    const pcts = l.ticks.map((t) => t.pct);
    expect([...pcts].sort((x, y) => x - y)).toEqual(pcts);
  });

  it("does not collapse short gaps (under max(10 min, 20% of span))", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(100) }), step("b", { startedAt: iso(400), endedAt: iso(500) })],
      { live: false },
    );
    expect(l.breaks).toEqual([]);
    expect(l.bars.find((b) => b.stepId === "b")!.leftPct).toBeCloseTo(80);
  });

  it("does not collapse a gap under 20% of the span even when it exceeds 10 minutes", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(1000) }), step("b", { startedAt: iso(1900), endedAt: iso(10 * H) })],
      { live: false },
    );
    expect(l.breaks).toEqual([]);
  });

  it("keeps a running open-ended bar after a gap", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(300) }), step("r", { status: "running", startedAt: iso(8 * H), endedAt: null })],
      { live: true, now: T0 + (8 * H + 600) * 1000 },
    );
    expect(l.breaks).toHaveLength(1);
    const r = l.bars.find((b) => b.stepId === "r")!;
    expect(r.open).toBe(true);
    expect(r.widthPct).toBeGreaterThan(20);
    expect(r.leftPct + r.widthPct).toBeLessThanOrEqual(100.0001);
  });

  it("has no breaks and unchanged linear positions without gaps", () => {
    const l = layoutSteps([step("a", { startedAt: iso(0), endedAt: iso(50) }), step("b", { startedAt: iso(50), endedAt: iso(100) })], { live: false });
    expect(l.breaks).toEqual([]);
    expect(l.ticks.map((t) => t.pct)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(l.bars.find((b) => b.stepId === "b")!.leftPct).toBeCloseTo(50);
  });

  it("is not fooled by overlapping steps that bridge a gap", () => {
    const l = layoutSteps(
      [step("a", { startedAt: iso(0), endedAt: iso(5 * H) }), step("b", { agent: "scan", startedAt: iso(60), endedAt: iso(120) })],
      { live: false },
    );
    expect(l.breaks).toEqual([]);
  });
});

describe("layoutSteps - malformed timestamps", () => {
  it("skips steps with an invalid startedAt and never produces NaN", () => {
    const l = layoutSteps(
      [step("bad", { startedAt: "not-a-date" }), step("null", { startedAt: null as unknown as string }), step("ok", { startedAt: iso(0), endedAt: iso(10) })],
      { live: false },
    );
    expect(l.bars.map((b) => b.stepId)).toEqual(["ok"]);
    for (const b of l.bars) {
      expect(Number.isFinite(b.leftPct)).toBe(true);
      expect(Number.isFinite(b.widthPct)).toBe(true);
    }
  });

  it("treats an invalid endedAt as open/zero-length and clamps end before start", () => {
    const l = layoutSteps(
      [
        step("inv", { startedAt: iso(0), endedAt: "garbage", status: "failed" }),
        step("rev", { agent: "scan", startedAt: iso(50), endedAt: iso(10) }),
        step("end", { agent: "triage", startedAt: iso(0), endedAt: iso(100) }),
      ],
      { live: false },
    );
    expect(l.bars).toHaveLength(3);
    for (const b of l.bars) {
      expect(Number.isFinite(b.leftPct)).toBe(true);
      expect(b.widthPct).toBeGreaterThanOrEqual(MIN_BAR_PCT);
    }
  });

  it("returns an empty layout when every step is invalid", () => {
    expect(layoutSteps([step("x", { startedAt: "nope" })], { live: false }).bars).toEqual([]);
  });
});
