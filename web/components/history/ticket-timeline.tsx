import type { TicketHistory } from "@/lib/history-types";
import { SegmentBar } from "../ui";
import { fmtOffset } from "@/lib/format";
import { ticketMilestones, ticketProgress, TICKET_PROGRESS } from "@/lib/cycle-stages";

function fmt(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

const STATUS_TAG: Record<string, string> = { done: "success", parked: "warn", flagged: "warn" };

/** One ticket: key, status tag, title, 4-segment progress and fixed / verified offsets. */
export function TicketCard({ history, cycleStartedAt }: { history: TicketHistory; cycleStartedAt: string }) {
  const { ticket, transitions } = history;
  const progress = ticketProgress(ticket.status);
  const { fixedMs, doneMs } = ticketMilestones(history, cycleStartedAt);
  return (
    <article className="card ticket-card">
      <div className="ticket-card__top">
        <span className="mono ticket-key">{ticket.jiraKey ?? "(no Jira key)"}</span>
        <span className={`tag tag--${STATUS_TAG[ticket.status] ?? "neutral"} tag--upper`}>{ticket.status.replace("_", " ")}</span>
      </div>
      <div className="ticket-card__title">{ticket.category}</div>
      <SegmentBar
        filled={progress.filled}
        total={TICKET_PROGRESS.length}
        tone={progress.attention ? "warning" : ticket.status === "done" ? "success" : "accent"}
        label={`${progress.filled} of ${TICKET_PROGRESS.length} stages complete`}
      />
      {transitions.length === 0 ? (
        <p className="muted-text small">No status history was recorded for this ticket; current status is {ticket.status}.</p>
      ) : (
        <div className="ticket-card__times">
          <span>{fixedMs !== null ? `Fixed ${fmtOffset(fixedMs)}` : "Not fixed yet"}</span>
          <span>{doneMs !== null ? `Verified ${fmtOffset(doneMs)}` : "Not verified yet"}</span>
        </div>
      )}
    </article>
  );
}

/** Per ticket: a chip sequence of status transitions in time order, with actor, time and note visible as text. */
export function TicketTimeline({ tickets }: { tickets: TicketHistory[] }) {
  if (tickets.length === 0) {
    return <p className="empty-state">No tickets were created for this cycle.</p>;
  }
  return (
    <ul className="ticket-timelines" aria-label="Ticket status timelines">
      {tickets.map(({ ticket, transitions }) => (
        <li className="ticket-timeline" key={ticket.id}>
          <h3 className="ticket-timeline__title">
            <span className="mono">{ticket.jiraKey ?? "(no Jira key)"}</span> <span className="muted-text">· {ticket.category}</span>{" "}
            <span className={`status-badge status-badge--${ticket.status}`}>{ticket.status}</span>
          </h3>
          {transitions.length === 0 ? (
            <p className="muted-text small">No status history was recorded for this ticket; current status is {ticket.status}.</p>
          ) : (
            <ol className="ticket-chips" aria-label={`Status history of ${ticket.jiraKey ?? ticket.category}`}>
              {transitions.map((t, i) => (
                <li className="ticket-chip" key={t.id} title={`${t.actor} at ${fmt(t.at)}${t.note ? ` — ${t.note}` : ""}`}>
                  <span className="ticket-chip__head">
                    {i > 0 ? (
                      <span className="ticket-chip__arrow" aria-hidden="true">
                        →
                      </span>
                    ) : null}
                    <span className={`status-badge status-badge--${t.toStatus}`}>{t.toStatus}</span>
                  </span>
                  <small className="ticket-chip__meta">
                    <span className="visually-hidden">by </span>
                    {t.actor} · <time dateTime={t.at}>{fmt(t.at)}</time>
                    {t.note ? <span className="ticket-chip__note"> · {t.note}</span> : null}
                  </small>
                </li>
              ))}
            </ol>
          )}
        </li>
      ))}
    </ul>
  );
}
