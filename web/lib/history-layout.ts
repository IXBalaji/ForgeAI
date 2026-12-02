/**
 * Pure (DB-free, DOM-free) logic for the history views: time-axis scaling,
 * lane ordering and sub-row packing, labels, ticket grouping and counts.
 */
import type { CycleState } from "./cycle-state";
import { resumeActionFor } from "./resume-request";
import type { RunFailure } from "./types";
import type { StepRow, TicketHistory, TicketRow, TransitionRow } from "./history-types";

/** Minimum bar width (% of the axis) so zero-duration steps stay visible/clickable. */
export const MIN_BAR_PCT = 0.8;

const LANE_ORDER = ["scan", "triage", "developer", "reviewer", "deploy", "release", "orchestrator"];

export function orderLanes(agents: Iterable<string>): string[] {
  const unique = [...new Set(agents)];
  const known = LANE_ORDER.filter((a) => unique.includes(a));
  const unknown = unique.filter((a) => !LANE_ORDER.includes(a)).sort();
  return [...known, ...unknown];
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return "<1s";
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export interface LayoutBar {
  stepId: string;
  agent: string;
  /** Sub-row within the lane (0-based); overlapping steps get different rows. */
  row: number;
  leftPct: number;
  widthPct: number;
  startMs: number;
  endMs: number;
  /** Still running: the bar is open-ended (extends to "now"). */
  open: boolean;
}

export interface LayoutLane {
  agent: string;
  rows: number;
}

export interface TimelineLayout {
  originMs: number;
  totalMs: number;
  lanes: LayoutLane[];
  bars: LayoutBar[];
}

export interface LayoutOptions {
  /** True when the cycle is running: running steps extend to `now`. */
  live: boolean;
  now?: number | null;
}

/** Last known timestamp of a step (ignoring open-endedness). */
function knownEnd(s: StepRow): number {
  return Date.parse(s.endedAt ?? s.startedAt);
}

export function layoutSteps(steps: StepRow[], opts: LayoutOptions): TimelineLayout {
  if (steps.length === 0) return { originMs: 0, totalMs: 0, lanes: [], bars: [] };

  const originMs = Math.min(...steps.map((s) => Date.parse(s.startedAt)));
  const maxKnown = Math.max(...steps.map(knownEnd));
  const liveEnd = opts.live && opts.now != null ? Math.max(opts.now, maxKnown) : maxKnown;
  const endOf = (s: StepRow) => (s.endedAt === null && s.status === "running" ? liveEnd : knownEnd(s));
  const axisEnd = Math.max(maxKnown, ...steps.map(endOf));
  const totalMs = axisEnd - originMs;
  const span = totalMs > 0 ? totalMs : 1;

  const sized = steps.map((s) => {
    const startMs = Date.parse(s.startedAt);
    const endMs = Math.max(endOf(s), startMs);
    let widthPct = Math.max(((endMs - startMs) / span) * 100, MIN_BAR_PCT);
    widthPct = Math.min(widthPct, 100);
    let leftPct = ((startMs - originMs) / span) * 100;
    if (leftPct + widthPct > 100) leftPct = 100 - widthPct;
    return { step: s, startMs, endMs, leftPct, widthPct, open: s.endedAt === null && s.status === "running" };
  });

  const lanes: LayoutLane[] = [];
  const bars: LayoutBar[] = [];
  for (const agent of orderLanes(steps.map((s) => s.agent))) {
    const inLane = sized
      .filter((x) => x.step.agent === agent)
      .sort((a, b) => a.startMs - b.startMs || a.step.id.localeCompare(b.step.id));
    const rowEnds: number[] = []; // right edge (%) per sub-row
    for (const x of inLane) {
      let row = rowEnds.findIndex((end) => x.leftPct >= end - 1e-9);
      if (row === -1) {
        row = rowEnds.length;
        rowEnds.push(0);
      }
      rowEnds[row] = x.leftPct + x.widthPct;
      bars.push({
        stepId: x.step.id,
        agent,
        row,
        leftPct: x.leftPct,
        widthPct: x.widthPct,
        startMs: x.startMs,
        endMs: x.endMs,
        open: x.open,
      });
    }
    lanes.push({ agent, rows: Math.max(1, rowEnds.length) });
  }
  return { originMs, totalMs, lanes, bars };
}

export function axisTicks(totalMs: number, count = 5): Array<{ pct: number; label: string }> {
  return Array.from({ length: count + 1 }, (_, i) => ({
    pct: (i / count) * 100,
    label: formatDuration((totalMs * i) / count),
  }));
}

/** Duration of a step in ms (open steps use `now` when given). */
export function stepDurationMs(step: StepRow, now: number | null): number | null {
  const start = Date.parse(step.startedAt);
  if (step.endedAt) return Math.max(0, Date.parse(step.endedAt) - start);
  if (step.status === "running" && now != null) return Math.max(0, now - start);
  return null;
}

/** Accessible name of a step bar, e.g. "developer · fixNext · A11Y-123 · failed · 2m 10s". */
export function stepLabel(step: StepRow, now: number | null): string {
  const dur = stepDurationMs(step, now);
  const parts = [step.agent, step.node];
  if (step.jiraKey) parts.push(step.jiraKey);
  parts.push(step.status);
  if (dur !== null) parts.push(formatDuration(dur));
  return parts.join(" · ");
}

/** Per ticket: transitions in time order, the creation row (fromStatus null) first on ties. */
export function groupTransitions(tickets: TicketRow[], transitions: TransitionRow[]): TicketHistory[] {
  const byTicket = new Map<string, TransitionRow[]>();
  for (const t of transitions) byTicket.set(t.ticketId, [...(byTicket.get(t.ticketId) ?? []), t]);
  return tickets.map((ticket) => ({
    ticket,
    transitions: [...(byTicket.get(ticket.id) ?? [])].sort((a, b) => {
      const dt = Date.parse(a.at) - Date.parse(b.at);
      if (dt !== 0) return dt;
      if ((a.fromStatus === null) !== (b.fromStatus === null)) return a.fromStatus === null ? -1 : 1;
      return 0;
    }),
  }));
}

export function countTicketsByStatus(tickets: Array<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const t of tickets) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return counts;
}

/**
 * Which step (if any) carries the Resume action: the latest failed step of a
 * failed cycle. Rules come from resumeActionFor (Task 11); abandoned, running
 * and completed cycles never offer it.
 */
export function resumableStepId(
  cycle: { state: CycleState; failure: RunFailure | null },
  steps: StepRow[],
): { stepId: string; action: "plain" | "force" } | null {
  const action = resumeActionFor(cycle.failure, cycle.state, false);
  if (!action) return null;
  const failed = steps.filter((s) => s.status === "failed");
  if (failed.length === 0) return null;
  const latest = failed.reduce((a, b) => (Date.parse(b.startedAt) >= Date.parse(a.startedAt) ? b : a));
  return { stepId: latest.id, action };
}
