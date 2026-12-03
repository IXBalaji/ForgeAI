import Link from "next/link";
import type { CycleSummary } from "@/lib/history-types";
import { cycleDurationMs } from "@/lib/dashboard";
import { fmtDayHeadingUtc, fmtTimeUtc, plural } from "@/lib/format";
import { formatDuration } from "@/lib/history-layout";
import { Icon, ModeTag, StateBadge } from "../ui";

/** The duration bar is full at 15 minutes. */
const FULL_BAR_MS = 15 * 60 * 1000;

export function cycleDuration(cycle: Pick<CycleSummary, "startedAt" | "endedAt" | "state">, now: number | null): string {
  const start = Date.parse(cycle.startedAt);
  if (cycle.endedAt) return formatDuration(Date.parse(cycle.endedAt) - start);
  if (cycle.state === "running" && now != null) return formatDuration(now - start);
  return "—";
}

/** "3 done" in green, other statuses as text, or a faint "None". */
export function TicketsCell({ cycle }: { cycle: Pick<CycleSummary, "ticketCounts" | "ticketTotal"> }) {
  if (cycle.ticketTotal === 0) return <span className="faint">None</span>;
  const done = cycle.ticketCounts.done ?? 0;
  const rest = Object.entries(cycle.ticketCounts)
    .filter(([status]) => status !== "done")
    .map(([status, n]) => `${n} ${status.replace("_", " ")}`);
  return (
    <>
      {done > 0 ? <span className="text-success text-strong">{done} done</span> : null}
      {done > 0 && rest.length > 0 ? " · " : null}
      {rest.length > 0 ? <span>{rest.join(" · ")}</span> : null}
    </>
  );
}

/** Groups newest-first cycles by UTC day, keeping order. */
export function groupByDay(cycles: CycleSummary[]): Array<{ day: string; cycles: CycleSummary[] }> {
  const groups: Array<{ day: string; cycles: CycleSummary[] }> = [];
  for (const c of cycles) {
    const day = fmtDayHeadingUtc(c.startedAt);
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.cycles.push(c);
    else groups.push({ day, cycles: [c] });
  }
  return groups;
}

/** Cycles grouped by day. Each row is clickable through a stretched link on the cycle id. */
export function CycleList({ cycles, emptyMessage = "No cycles have been recorded yet." }: { cycles: CycleSummary[]; emptyMessage?: string }) {
  if (cycles.length === 0) {
    return <p className="empty-state">{emptyMessage}</p>;
  }
  return (
    <div className="table-wrap">
      <table className="data-table history-table">
        <caption className="visually-hidden">Remediation cycles, newest first. Times are UTC.</caption>
        <thead>
          <tr>
            <th scope="col">Cycle</th>
            <th scope="col">Mode</th>
            <th scope="col">Status</th>
            <th scope="col">Started (UTC)</th>
            <th scope="col" className="col-duration">Duration</th>
            <th scope="col">Tickets</th>
            <th scope="col">Epic</th>
            <th scope="col" className="col-chevron">
              <span className="visually-hidden">Open</span>
            </th>
          </tr>
        </thead>
        {groupByDay(cycles).map((g) => (
          <tbody key={g.day}>
            <tr className="day-row">
              <th colSpan={8} scope="colgroup">
                {g.day} <span className="day-row__count">· {plural(g.cycles.length, "cycle")}</span>
              </th>
            </tr>
            {g.cycles.map((c) => {
              const ms = cycleDurationMs(c);
              const pct = ms === null ? 0 : Math.max(2, Math.min(100, (ms / FULL_BAR_MS) * 100));
              return (
                <tr key={c.id} className="row-link">
                  <td>
                    <Link href={`/history/${encodeURIComponent(c.id)}`} className="row-link__anchor mono">
                      {c.id.slice(0, 8)}
                      <span className="visually-hidden"> — view history</span>
                    </Link>
                  </td>
                  <td>
                    <ModeTag mode={c.mode} />
                  </td>
                  <td>
                    <StateBadge state={c.state} />
                  </td>
                  <td className="mono muted-strong">
                    <time dateTime={c.startedAt}>{fmtTimeUtc(c.startedAt)}</time>
                  </td>
                  <td>
                    <div className="duration">
                      <span className="mono duration__text">{cycleDuration(c, null)}</span>
                      <span className="duration__bar" aria-hidden="true">
                        <span className="duration__fill" style={{ width: `${pct}%` }} />
                      </span>
                    </div>
                  </td>
                  <td>
                    <TicketsCell cycle={c} />
                  </td>
                  <td>{c.epicKey ? <span className="mono">{c.epicKey}</span> : <span className="faint">—</span>}</td>
                  <td className="col-chevron faint">
                    <Icon name="chevron-right" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}


