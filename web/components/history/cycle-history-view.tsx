"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CycleHistory } from "@/lib/history-types";
import { resumableStepId, formatDuration } from "@/lib/history-layout";
import { createRequestGuard, shouldPoll } from "@/lib/history-polling";
import { buildActivity, summarizeStages } from "@/lib/cycle-stages";
import type { RunMode } from "@/lib/types";
import { CycleHeader } from "./cycle-header";
import { CycleSwimlane } from "./cycle-swimlane";
import { StepDetail } from "./step-detail";
import { TicketCard, TicketTimeline } from "./ticket-timeline";
import { ActivityFeed } from "./activity-feed";

const POLL_MS = 5000;

/** Client wrapper: shows one cycle's history and polls the API every 5 s while the cycle is running. */
export function CycleHistoryView({ initial }: { initial: CycleHistory }) {
  const [data, setData] = useState<CycleHistory>(initial);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [now, setNow] = useState<number | null>(null);
  const [refreshError, setRefreshError] = useState(false);
  const cycleId = data.cycle.id;
  const running = data.cycle.state === "running";

  const guard = useRef(createRequestGuard());

  const refresh = useCallback(async () => {
    const { seq, signal } = guard.current.begin();
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(cycleId)}`, { cache: "no-store", signal });
      if (!res.ok) throw new Error(String(res.status));
      const next = (await res.json()) as CycleHistory;
      if (!guard.current.isCurrent(seq)) return; // stale or aborted
      setData(next);
      setRefreshError(false);
      setNow(Date.now());
    } catch {
      if (!guard.current.isCurrent(seq)) return;
      setRefreshError(true);
      setNow(Date.now());
    } finally {
      guard.current.finish(seq);
    }
  }, [cycleId]);

  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const g = guard.current;
    const id = setInterval(() => {
      if (shouldPoll("running", g.inFlight())) void refresh();
    }, POLL_MS);
    return () => {
      clearInterval(id);
      g.abort();
    };
  }, [running, refresh]);

  const selected = data.steps.find((s) => s.id === selectedId) ?? null;
  const resumable = resumableStepId(data.cycle, data.steps);

  const closeDetail = () => {
    const id = selectedId;
    setSelectedId(null);
    if (id) requestAnimationFrame(() => document.getElementById(`step-bar-${id}`)?.focus());
  };

  // "View error" in the activity feed opens the full step timeline on that step.
  const viewError = (stepId: string) => {
    setShowAll(true);
    setSelectedId(stepId);
  };

  const hasHistory = data.tickets.some((t) => t.transitions.length > 0);
  const stages = useMemo(
    () => summarizeStages(data.cycle.mode as RunMode, data.steps, data.cycle.ticketTotal, now),
    [data.cycle.mode, data.steps, data.cycle.ticketTotal, now],
  );
  const events = useMemo(() => buildActivity(data.cycle, data.steps, data.tickets), [data.cycle, data.steps, data.tickets]);
  const doneCount = data.tickets.filter((t) => t.ticket.status === "done").length;

  return (
    <main className="page">
      <CycleHeader data={data} />
      {running ? (
        <p className="muted-text" role="status">
          This cycle is running — refreshing every 5 seconds.
          {refreshError ? " The last refresh failed; showing the previous data." : ""}
        </p>
      ) : null}

      {data.steps.length > 0 ? (
        <section aria-label="Pipeline stages" className="stage-strip">
          {stages.map((s, i) => (
            <div key={s.stage} className={`stage-tile stage-tile--${s.state}${s.retries > 0 ? " stage-tile--warn" : ""}`}>
              <div className="stage-tile__name">
                {i + 1} {s.label}
                {s.retries > 0 ? <span className="tag tag--warn">{s.retries} retr{s.retries === 1 ? "y" : "ies"}</span> : null}
              </div>
              <div className="mono stage-tile__time">{s.durationMs !== null ? formatDuration(s.durationMs) : "—"}</div>
              <div className="stage-tile__result">{s.result}</div>
            </div>
          ))}
        </section>
      ) : null}

      <div className="split split--detail">
        <section className="card panel panel--lg" aria-labelledby="activity-heading">
          <div className="panel__head">
            <h2 id="activity-heading" className="card__title card__title--sm">Activity</h2>
            <span className="muted-text small">Key events · times from cycle start</span>
            {data.steps.length > 0 ? (
              <button type="button" className="link-button panel__head-end" aria-expanded={showAll} aria-controls="all-steps" onClick={() => setShowAll((v) => !v)}>
                {showAll ? "Hide all steps" : `Show all ${data.steps.length} steps`}
              </button>
            ) : null}
          </div>
          <ActivityFeed events={events} onViewError={viewError} />

          <div id="all-steps" hidden={!showAll} className="all-steps">
            <h3 id="timeline-heading" className="all-steps__title">Agent timeline</h3>
            <CycleSwimlane steps={data.steps} live={running} now={now} selectedId={selectedId} onSelect={setSelectedId} />
            {selected ? (
              <StepDetail
                step={selected}
                cycleId={cycleId}
                now={now}
                resumeAction={resumable?.stepId === selected.id ? resumable.action : null}
                onClose={closeDetail}
                onResumed={() => void refresh()}
              />
            ) : null}
          </div>
        </section>

        <section className="tickets-col" aria-labelledby="tickets-heading">
          <h2 id="tickets-heading" className="card__title card__title--sm">
            Tickets {data.tickets.length > 0 ? <span className="muted-text tickets-col__count">{doneCount} done</span> : null}
          </h2>
          {data.tickets.length > 0 && !hasHistory ? (
            <p className="muted-text">No status history was recorded for this cycle; showing current ticket statuses.</p>
          ) : null}
          {data.tickets.length === 0 ? (
            <p className="empty-state">No tickets were created for this cycle.</p>
          ) : (
            data.tickets.map((t) => <TicketCard key={t.ticket.id} history={t} cycleStartedAt={data.cycle.startedAt} />)
          )}
          {hasHistory ? (
            <details className="disclosure">
              <summary>Full status history</summary>
              <TicketTimeline tickets={data.tickets} />
            </details>
          ) : null}
        </section>
      </div>
    </main>
  );
}
