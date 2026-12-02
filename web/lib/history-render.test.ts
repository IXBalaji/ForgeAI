import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// next/link needs no router for static markup, but keep the test hermetic.
vi.mock("next/link", () => ({
  default: (props: { href: string; children?: unknown }) => createElement("a", { href: props.href }, props.children as never),
}));

import { CycleSwimlane } from "@/components/history/cycle-swimlane";
import { TicketTimeline } from "@/components/history/ticket-timeline";
import { StepDetail } from "@/components/history/step-detail";
import { CycleHistoryView } from "@/components/history/cycle-history-view";
import { CycleList } from "@/components/history/cycle-list";
import type { CycleHistory, CycleSummary, StepRow } from "./history-types";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

const step = (id: string, over: Partial<StepRow> = {}): StepRow => ({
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
});

const cycle = (over: Partial<CycleSummary> = {}): CycleSummary => ({
  id: "c1",
  cycleNumber: 1,
  mode: "full",
  startedAt: iso(0),
  endedAt: iso(400),
  state: "completed",
  epicKey: "EP-1",
  ticketCounts: { done: 1 },
  ticketTotal: 1,
  failure: null,
  ...over,
});

const ticket = {
  ticket: { id: "t1", jiraKey: "A11Y-123", epicKey: "EP-1", category: "forms", status: "done", createdAt: iso(1), issueCount: 2 },
  transitions: [
    { id: "h1", ticketId: "t1", fromStatus: null, toStatus: "open", actor: "orchestrator", at: iso(1), note: "created" },
    { id: "h2", ticketId: "t1", fromStatus: "open", toStatus: "in_progress", actor: "developer", at: iso(10), note: null },
    { id: "h3", ticketId: "t1", fromStatus: "in_progress", toStatus: "done", actor: "reviewer", at: iso(90), note: "approved" },
  ],
};

const view = (h: CycleHistory) => renderToStaticMarkup(createElement(CycleHistoryView, { initial: h }));

describe("history render smoke tests", () => {
  it("running cycle: open-ended bar, state badge, auto-refresh notice", () => {
    const h: CycleHistory = {
      cycle: cycle({ state: "running", endedAt: null }),
      steps: [
        step("s1", { agent: "scan", node: "scan", endedAt: iso(30) }),
        step("s2", { status: "running", endedAt: null, startedAt: iso(30), ticketId: "t1", jiraKey: "A11Y-123" }),
      ],
      tickets: [ticket],
    };
    const html = view(h);
    expect(html).toContain("running");
    expect(html).toContain("refreshing every 5 seconds");
    expect(html).toContain('aria-label="developer · fixNext · A11Y-123 · running"');
    expect(html).toContain("step-bar--open");
    expect(html).toContain('aria-label="scan · scan · success · 30s"');
  });

  it("failed cycle with a retried step: labels, failed text and long error truncated in the lane title", () => {
    const longError = "x".repeat(600);
    const steps = [
      step("a", { status: "retried", attempt: 1, startedAt: iso(0), endedAt: iso(20), ticketId: "t1", jiraKey: "A11Y-123" }),
      step("b", { status: "failed", attempt: 2, startedAt: iso(30), endedAt: iso(160), ticketId: "t1", jiraKey: "A11Y-123", errorMessage: longError }),
    ];
    const html = renderToStaticMarkup(
      createElement(CycleSwimlane, { steps, live: false, now: null, selectedId: null, onSelect: () => {} }),
    );
    expect(html).toContain('aria-label="developer · fixNext · A11Y-123 · failed · 2m 10s"');
    expect(html).toContain("step-bar--retried");
    expect(html).toContain("step-bar--failed");
    expect(html).not.toContain("x".repeat(300));
    expect(html).toContain("developer lane");
  });

  it("step detail shows error, request id, model, tokens, branch and a plain Resume for a transient failure", () => {
    const s = step("b", {
      status: "failed",
      attempt: 2,
      errorCategory: "transient",
      errorMessage: "overloaded [REDACTED]",
      requestId: "req_abc",
      model: "claude-sonnet-5-5",
      inputTokens: 100,
      outputTokens: 50,
      branch: "a11y/forms",
    });
    const html = renderToStaticMarkup(
      createElement(StepDetail, { step: s, cycleId: "c1", now: null, resumeAction: "plain", onClose: () => {}, onResumed: () => {} }),
    );
    for (const text of ["overloaded [REDACTED]", "req_abc", "claude-sonnet-5-5", "100 in / 50 out", "a11y/forms", "transient", "Resume", "Close details"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Resume anyway");
  });

  it("step detail offers the force action for permanent and nothing when no action", () => {
    const s = step("b", { status: "failed" });
    const force = renderToStaticMarkup(
      createElement(StepDetail, { step: s, cycleId: "c1", now: null, resumeAction: "force", onClose: () => {}, onResumed: () => {} }),
    );
    expect(force).toContain("Resume anyway (force)");
    const none = renderToStaticMarkup(
      createElement(StepDetail, { step: s, cycleId: "c1", now: null, resumeAction: null, onClose: () => {}, onResumed: () => {} }),
    );
    expect(none).not.toContain("Resume");
  });

  it("failed cycle view renders failed state; abandoned cycle renders abandoned", () => {
    const failedHtml = view({
      cycle: cycle({ state: "failed", failure: { node: "fixNext", category: "transient", message: "x", requestId: null, failedAt: iso(100) } }),
      steps: [step("b", { status: "failed", endedAt: iso(100) })],
      tickets: [ticket],
    });
    expect(failedHtml).toContain("state-badge--failed");
    const abandonedHtml = view({ cycle: cycle({ state: "abandoned" }), steps: [step("b", { status: "failed" })], tickets: [] });
    expect(abandonedHtml).toContain("state-badge--abandoned");
    expect(abandonedHtml).toContain("No tickets were created for this cycle.");
  });

  it("legacy cycle without steps shows the no-data message and a plain ticket list", () => {
    const html = view({
      cycle: cycle(),
      steps: [],
      tickets: [{ ticket: ticket.ticket, transitions: [] }],
    });
    expect(html).toContain("No step data was recorded for this cycle.");
    expect(html).toContain("A11Y-123");
    expect(html).toContain("No status history was recorded");
  });

  it("ticket timeline renders chips in order with actor and note as visible text", () => {
    const html = renderToStaticMarkup(createElement(TicketTimeline, { tickets: [ticket] }));
    const chips = html.slice(html.indexOf("ticket-chips"));
    const pos = ["open</span>", "in_progress</span>", "done</span>"].map((t) => chips.indexOf(t));
    expect(pos.every((p) => p >= 0)).toBe(true);
    expect([...pos].sort((x, y) => x - y)).toEqual(pos);
    expect(html).toContain("reviewer");
    expect(html).toContain("approved");
  });

  it("cycle list renders state badges and links", () => {
    const html = renderToStaticMarkup(createElement(CycleList, { cycles: [cycle(), cycle({ id: "c2", state: "failed" })] }));
    expect(html).toContain('href="/history/c1"');
    expect(html).toContain("state-badge--failed");
    expect(renderToStaticMarkup(createElement(CycleList, { cycles: [] }))).toContain("No cycles have been recorded yet.");
  });

  it("escapes markup in error text (no raw HTML injection)", () => {
    const s = step("b", { status: "failed", errorMessage: "<img src=x onerror=alert(1)>" });
    const html = renderToStaticMarkup(
      createElement(StepDetail, { step: s, cycleId: "c1", now: null, resumeAction: null, onClose: () => {}, onResumed: () => {} }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});
