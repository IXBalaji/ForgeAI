import Link from "next/link";
import type { CycleSummary } from "@/lib/history-types";
import { StateBadge, cycleDuration, ticketCountText } from "./cycle-header";

export function CycleList({ cycles }: { cycles: CycleSummary[] }) {
  if (cycles.length === 0) {
    return <p className="muted">No cycles have been recorded yet.</p>;
  }
  return (
    <div className="history-table-wrap">
      <table className="history-table">
        <caption className="visually-hidden">Remediation cycles, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Cycle</th>
            <th scope="col">State</th>
            <th scope="col">Started</th>
            <th scope="col">Duration</th>
            <th scope="col">Tickets</th>
            <th scope="col">Epic</th>
          </tr>
        </thead>
        <tbody>
          {cycles.map((c) => (
            <tr key={c.id}>
              <th scope="row">
                <Link href={`/history/${encodeURIComponent(c.id)}`}>
                  <code>{c.id}</code>
                  <span className="visually-hidden"> — view history</span>
                </Link>
                <div className="muted">
                  <small>{c.mode}</small>
                </div>
              </th>
              <td>
                <StateBadge state={c.state} />
              </td>
              <td>
                <time dateTime={c.startedAt}>{c.startedAt.replace("T", " ").replace(/\.\d+Z$/, "Z")}</time>
              </td>
              <td>{cycleDuration(c, null)}</td>
              <td>{ticketCountText(c)}</td>
              <td>{c.epicKey ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
