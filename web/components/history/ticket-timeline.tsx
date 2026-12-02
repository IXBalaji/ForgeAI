import type { TicketHistory } from "@/lib/history-types";

function fmt(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

/** Per ticket: a chip sequence of status transitions in time order, with actor, time and note visible as text. */
export function TicketTimeline({ tickets }: { tickets: TicketHistory[] }) {
  if (tickets.length === 0) {
    return <p className="muted">No tickets were created for this cycle.</p>;
  }
  return (
    <ul className="ticket-timelines" aria-label="Ticket status timelines">
      {tickets.map(({ ticket, transitions }) => (
        <li className="ticket-timeline" key={ticket.id}>
          <h3 className="ticket-timeline__title">
            <span>{ticket.jiraKey ?? "(no Jira key)"}</span> <span className="muted">· {ticket.category}</span>{" "}
            <span className={`status-badge status-badge--${ticket.status}`}>{ticket.status}</span>
          </h3>
          {transitions.length === 0 ? (
            <p className="muted">
              <small>No status history was recorded for this ticket; current status is {ticket.status}.</small>
            </p>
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
