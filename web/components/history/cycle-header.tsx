import type { CycleSummary } from "@/lib/history-types";
import { formatDuration } from "@/lib/history-layout";

export const STATE_GLYPH: Record<string, string> = { running: "…", completed: "✓", failed: "✕", abandoned: "⊘" };

/** State badge: glyph + text, never colour alone. */
export function StateBadge({ state }: { state: CycleSummary["state"] }) {
  return (
    <span className={`state-badge state-badge--${state}`}>
      <span aria-hidden="true">{STATE_GLYPH[state]} </span>
      {state}
    </span>
  );
}

export function cycleDuration(cycle: Pick<CycleSummary, "startedAt" | "endedAt" | "state">, now: number | null): string {
  const start = Date.parse(cycle.startedAt);
  if (cycle.endedAt) return formatDuration(Date.parse(cycle.endedAt) - start);
  if (cycle.state === "running" && now != null) return formatDuration(now - start);
  return "—";
}

/** "3 open · 2 done" or "none". */
export function ticketCountText(cycle: Pick<CycleSummary, "ticketCounts" | "ticketTotal">): string {
  const parts = Object.entries(cycle.ticketCounts).map(([status, n]) => `${n} ${status}`);
  return parts.length > 0 ? parts.join(" · ") : "no tickets";
}

export function CycleHeader({ cycle, now }: { cycle: CycleSummary; now: number | null }) {
  return (
    <header className="page-header cycle-header">
      <h1>
        Cycle <code>{cycle.id}</code> <StateBadge state={cycle.state} />
      </h1>
      <p className="muted">
        Started <time dateTime={cycle.startedAt}>{cycle.startedAt}</time> · Duration {cycleDuration(cycle, now)} · Mode{" "}
        {cycle.mode} · Epic {cycle.epicKey ?? "none"} · Tickets: {ticketCountText(cycle)}
      </p>
    </header>
  );
}
