import type { ActivityEvent } from "@/lib/cycle-stages";
import { fmtOffset } from "@/lib/format";

/** Vertical timeline of key events: "+m:ss from start", a dot (orange = failure, green = completion) and text. */
export function ActivityFeed({ events, onViewError }: { events: ActivityEvent[]; onViewError: (stepId: string) => void }) {
  if (events.length === 0) {
    return <p className="empty-state">No activity has been recorded for this cycle.</p>;
  }
  return (
    <ol className="activity" aria-label="Key events">
      {events.map((e) => (
        <li key={e.id} className={`activity__item activity__item--${e.tone}`}>
          <span className="activity__time mono">{fmtOffset(e.atMs)}</span>
          <span className="activity__dot" aria-hidden="true" />
          <span className="activity__body">
            <span className={`activity__title${e.tone === "warn" ? " activity__title--warn" : ""}`}>{e.title}</span>
            {e.detail || e.stepId ? (
              <span className="activity__sub">
                {e.stepId ? (
                  <button type="button" className="link-button" onClick={() => onViewError(e.stepId as string)}>
                    View error
                  </button>
                ) : null}
                {e.stepId && e.detail ? " · " : null}
                {e.detail}
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}
