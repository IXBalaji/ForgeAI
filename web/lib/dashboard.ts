/** Pure helpers for the dashboard cards (DB-free, DOM-free). */
import type { CycleSummary } from "./history-types";
import { formatDuration } from "./history-layout";
import type { CheckResult } from "./diagnostics-shared";
import type { RunMode } from "./types";
import { STAGES_BY_MODE } from "./cycle-stages";
import type { Stage } from "./types";

/** Most recent completed full-mode cycle (the list is newest first). */
export function lastFullCycle(cycles: CycleSummary[]): CycleSummary | null {
  return cycles.find((c) => c.mode === "full" && c.state === "completed" && c.endedAt) ?? null;
}

export function cycleDurationMs(c: Pick<CycleSummary, "startedAt" | "endedAt">): number | null {
  if (!c.endedAt) return null;
  const ms = Date.parse(c.endedAt) - Date.parse(c.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** "Fixed 3 of 3 tickets in 11m 39s" — or, when no tickets were needed, a plain completion line. */
export function outcomeSentence(c: CycleSummary): string {
  const ms = cycleDurationMs(c);
  const took = ms === null ? "" : ` in ${formatDuration(ms)}`;
  if (c.ticketTotal === 0) return `Completed${took} — no tickets needed`;
  const done = c.ticketCounts.done ?? 0;
  return `Fixed ${done} of ${c.ticketTotal} ticket${c.ticketTotal === 1 ? "" : "s"}${took}`;
}

export interface HealthRow {
  key: string;
  tone: "ok" | "warning" | "danger";
  text: string;
  /** Right-hand caption ("Critical · OK"); links render instead when `action` is set. */
  caption?: string;
  action?: string;
}

/** Critical and optional services grouped while healthy; each unhealthy service gets its own row with a fix action. */
export function healthRows(results: CheckResult[]): HealthRow[] {
  const rows: HealthRow[] = [];
  const group = (severity: "critical" | "optional", title: string) => {
    const all = results.filter((r) => r.severity === severity);
    const ok = all.filter((r) => r.status === "ok");
    if (ok.length > 0) {
      rows.push({ key: `${severity}-ok`, tone: "ok", text: ok.map((r) => r.label).join(", "), caption: `${title} · OK` });
    }
    for (const r of all.filter((x) => x.status !== "ok")) {
      rows.push({
        key: r.id,
        tone: severity === "critical" || r.status === "failed" ? "danger" : "warning",
        text: r.label,
        action: r.status === "not_configured" ? "Connect" : "Fix",
      });
    }
  };
  group("critical", "Critical");
  group("optional", "Optional");
  return rows;
}

/** Number of lit segments in a run's stage bar, and the segment total, for its mode. */
export function stageBar(mode: RunMode, stage: Stage): { current: number; total: number } {
  const stages = STAGES_BY_MODE[mode];
  const idx = stages.indexOf(stage as (typeof stages)[number]);
  return { current: Math.max(idx, 0) + 1, total: stages.length };
}

export function greeting(now: Date = new Date()): string {
  const h = now.getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}
