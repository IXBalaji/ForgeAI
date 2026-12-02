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

export interface LayoutBreak {
  /** Position of the fixed-width break marker (% of the axis). */
  leftPct: number;
  widthPct: number;
  gapMs: number;
  /** Visible text, e.g. "idle 3h 12m". */
  label: string;
}

export interface TimelineLayout {
  originMs: number;
  /** Wall-clock span from first start to last end (idle gaps included). */
  totalMs: number;
  lanes: LayoutLane[];
  bars: LayoutBar[];
  /** Collapsed idle gaps (fixed width, same x on every lane). */
  breaks: LayoutBreak[];
  /** Axis tick labels (elapsed wall-clock time) at positions that stay monotonic across breaks. */
  ticks: Array<{ pct: number; label: string }>;
}

export interface LayoutOptions {
  /** True when the cycle is running: running steps extend to `now`. */
  live: boolean;
  now?: number | null;
}

/** Idle gaps longer than max(10 min, 20% of the span) are collapsed into a break marker. */
export const MIN_IDLE_BREAK_MS = 10 * 60 * 1000;
export const IDLE_BREAK_SPAN_FRACTION = 0.2;
/** Width of a collapsed gap on the axis (% of the axis). */
export const BREAK_PCT = 3;

const validMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
};

/** Last known timestamp of a step (ignoring open-endedness). */
function knownEnd(s: StepRow, start: number): number {
  return Math.max(validMs(s.endedAt) ?? start, start);
}

interface Piece {
  startMs: number;
  endMs: number;
  startPct: number;
  endPct: number;
}

export function layoutSteps(allSteps: StepRow[], opts: LayoutOptions): TimelineLayout {
  // Steps with an unparsable start cannot be placed on the axis: skip them (never NaN).
  const steps = allSteps.filter((s) => validMs(s.startedAt) !== null);
  if (steps.length === 0) return { originMs: 0, totalMs: 0, lanes: [], bars: [], breaks: [], ticks: [] };

  const startOf = (s: StepRow) => validMs(s.startedAt) as number;
  const originMs = Math.min(...steps.map(startOf));
  const maxKnown = Math.max(...steps.map((s) => knownEnd(s, startOf(s))));
  const liveEnd = opts.live && opts.now != null && Number.isFinite(opts.now) ? Math.max(opts.now, maxKnown) : maxKnown;
  const isOpen = (s: StepRow) => validMs(s.endedAt) === null && s.status === "running";
  const endOf = (s: StepRow) => (isOpen(s) ? Math.max(liveEnd, startOf(s)) : knownEnd(s, startOf(s)));
  const axisEnd = Math.max(maxKnown, ...steps.map(endOf));
  const totalMs = axisEnd - originMs;

  // Merge busy intervals across all steps, then find collapsible idle gaps.
  const intervals = steps.map((s) => [startOf(s), endOf(s)] as [number, number]).sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  const threshold = Math.max(MIN_IDLE_BREAK_MS, IDLE_BREAK_SPAN_FRACTION * totalMs);
  const gaps: Array<{ from: number; to: number }> = [];
  for (let i = 1; i < merged.length; i++) {
    if (merged[i][0] - merged[i - 1][1] > threshold) gaps.push({ from: merged[i - 1][1], to: merged[i][0] });
  }

  // Linear pieces between collapsed gaps.
  const bounds: Array<[number, number]> = [];
  let cursor = originMs;
  for (const g of gaps) {
    bounds.push([cursor, g.from]);
    cursor = g.to;
  }
  bounds.push([cursor, axisEnd]);
  const linearMs = Math.max(bounds.reduce((n, [a, b]) => n + (b - a), 0), 1);
  const availPct = 100 - BREAK_PCT * gaps.length;
  const pieces: Piece[] = [];
  let doneMs = 0;
  bounds.forEach(([a, b], k) => {
    const startPct = (doneMs / linearMs) * availPct + BREAK_PCT * k;
    doneMs += b - a;
    pieces.push({ startMs: a, endMs: b, startPct, endPct: (doneMs / linearMs) * availPct + BREAK_PCT * k });
  });
  const pieceAt = (t: number) => pieces.find((p) => t >= p.startMs && t <= p.endMs) ?? pieces[pieces.length - 1];
  const toPct = (t: number) => {
    const p = pieceAt(t);
    const len = p.endMs - p.startMs;
    return len > 0 ? p.startPct + ((t - p.startMs) / len) * (p.endPct - p.startPct) : p.startPct;
  };

  const breaks: LayoutBreak[] = gaps.map((g, k) => ({
    leftPct: pieces[k].endPct,
    widthPct: BREAK_PCT,
    gapMs: g.to - g.from,
    label: `idle ${formatDuration(g.to - g.from)}`,
  }));

  const sized = steps.map((s) => {
    const startMs = startOf(s);
    const endMs = Math.max(endOf(s), startMs);
    const piece = pieceAt(startMs);
    const widthPct = Math.min(Math.max(toPct(endMs) - toPct(startMs), MIN_BAR_PCT), 100);
    let leftPct = toPct(startMs);
    // Keep the bar inside its piece so it never covers a break marker.
    if (leftPct + widthPct > piece.endPct) leftPct = Math.max(piece.endPct - widthPct, piece.startPct);
    if (leftPct + widthPct > 100) leftPct = 100 - widthPct;
    return { step: s, startMs, endMs, leftPct, widthPct, open: isOpen(s) };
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

  const ticks =
    gaps.length === 0
      ? axisTicks(totalMs, 5)
      : Array.from({ length: 6 }, (_, i) => {
          const pct = (i / 5) * 100;
          const p = pieces.find((x) => pct <= x.endPct + 1e-9) ?? pieces[pieces.length - 1];
          const clamped = Math.min(Math.max(pct, p.startPct), p.endPct);
          const span = p.endPct - p.startPct;
          const ms = span > 0 ? p.startMs + ((clamped - p.startPct) / span) * (p.endMs - p.startMs) : p.startMs;
          return { pct, label: formatDuration(ms - originMs) };
        });
  return { originMs, totalMs, lanes, bars, breaks, ticks };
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
