"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { StageTracker } from "./stage-tracker";
import { ShortId } from "./ui";
import type { RunStatus } from "@/lib/types";
import type { CycleHistory } from "@/lib/history-types";
import { filterActivityLines } from "@/lib/activity-feed";
import { MODE_LABEL, RESULTS_COPY as COPY } from "@/lib/results-constants";
import { STAGES_BY_MODE } from "@/lib/cycle-stages";
import { describeActivity, parseLogLine } from "@/lib/live-run";
import { fmtElapsed } from "@/lib/format";

const FEED_LINES = 200;
const TICKETS_POLL_MS = 5000;

const TICKET_STATE: Record<string, string> = {
  open: "Queued",
  in_progress: "Fixing",
  in_review: "In review",
  done: "Done",
  parked: "Parked",
  flagged: "Flagged",
};

interface LiveRunProps {
  status: RunStatus;
  /** "11m 39s" of the previous full cycle, when known. */
  lastCycleTook?: string | null;
}

/** Replaces the old "Pipeline Progress" grid: plain-words activity, stage tracker, tickets and a live log. */
export function LiveRun({ status, lastCycleTook }: LiveRunProps) {
  const elapsed = useElapsed(status.startedAt);
  const stages = STAGES_BY_MODE[status.mode];
  const stageNo = Math.max(stages.indexOf(status.stage as (typeof stages)[number]), 0) + 1;
  const activity = describeActivity(status.stage, status.stageDetail);
  const cycleNote = status.loopIterationHint && status.loopIterationHint > 1 ? ` · pass ${status.loopIterationHint}` : "";

  return (
    <main className="page">
      <div className="page-head page-head--bottom">
        <div className="page-head__text">
          <div className="status-line">
            <span className="pill pill--accent">
              <span className="dot dot--accent dot--pulse" aria-hidden="true" />
              Running
            </span>
            <ShortId id={status.cycleId} /> · {MODE_LABEL[status.mode]}
          </div>
          <h1 className="page-head__title--run">{activity}</h1>
          <p>
            Stage {stageNo} of {stages.length}
            {cycleNote} · elapsed <span className="mono text-strong" aria-label={`Elapsed time: ${elapsed}`}>{elapsed}</span>
            {lastCycleTook ? <> · last full cycle took {lastCycleTook}</> : null}
          </p>
        </div>
      </div>

      <StageTracker mode={status.mode} currentStage={status.stage} failed={status.failed} />

      <div className="split split--run">
        <TicketsPanel cycleId={status.cycleId} />
        <LogPanel lines={status.recentLog} cycleId={status.cycleId} />
      </div>
    </main>
  );
}

function TicketsPanel({ cycleId }: { cycleId: string }) {
  const [data, setData] = useState<CycleHistory | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/history/${encodeURIComponent(cycleId)}`, { cache: "no-store" });
      if (res.ok) setData((await res.json()) as CycleHistory);
    } catch {
      /* best-effort panel */
    }
  }, [cycleId]);

  useEffect(() => {
    void load();
    const id = setInterval(load, TICKETS_POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  const tickets = data?.tickets ?? [];
  const branch = data?.steps.map((s) => s.branch).filter((b): b is string => !!b).pop() ?? null;

  return (
    <section className="card panel" aria-labelledby="run-tickets-heading">
      <h2 id="run-tickets-heading" className="card__title card__title--sm">Tickets in this run</h2>
      {tickets.length === 0 ? (
        <p className="muted-text">{data ? "No tickets yet — they appear once classification finishes." : "Loading tickets…"}</p>
      ) : (
        <ul className="ticket-rows">
          {tickets.map(({ ticket }) => {
            const active = ticket.status === "in_progress";
            return (
              <li key={ticket.id} className={`ticket-row${active ? " ticket-row--active" : ""}`}>
                <div className="ticket-row__top">
                  <span className="mono ticket-key">{ticket.jiraKey ?? "No Jira key"}</span>
                  <span className={`ticket-row__state${active ? " ticket-row__state--active" : ""}`}>
                    {active ? <span className="dot dot--accent dot--pulse" aria-hidden="true" /> : null}
                    {TICKET_STATE[ticket.status] ?? ticket.status}
                  </span>
                </div>
                <div className="ticket-row__title">{ticket.category}</div>
                {active && ticket.issueCount > 0 ? (
                  <div className="ticket-row__meta">
                    {ticket.issueCount} issue{ticket.issueCount === 1 ? "" : "s"}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {branch ? (
        <div className="panel__foot">
          Branch <span className="mono text-strong">{branch}</span>
        </div>
      ) : null}
    </section>
  );
}

function LogPanel({ lines, cycleId }: { lines: string[]; cycleId: string }) {
  const parsed = filterActivityLines(lines, FEED_LINES)
    .map(parseLogLine)
    .filter((l): l is NonNullable<typeof l> => l !== null);
  const [autoScroll, setAutoScroll] = useState(true);
  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (autoScroll && feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [parsed.length, autoScroll]);

  // Scrolling up pauses auto-scroll; scrolling back to the bottom resumes it.
  const onScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setAutoScroll((prev) => (prev === atBottom ? prev : atBottom));
  };

  return (
    <section className="card log-panel" aria-labelledby="live-log-heading">
      <div className="log-panel__head">
        <h2 id="live-log-heading" className="card__title card__title--sm">Live log</h2>
        <span className="muted-text small">{autoScroll ? "Following latest output" : "Paused — scroll to the end to follow"}</span>
        <label className="check-label log-panel__auto">
          <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
          Auto-scroll
        </label>
        <Link href={`/logs?cycle=${encodeURIComponent(cycleId)}`}>Open full log</Link>
      </div>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard reachable */}
      <div ref={feedRef} className="log-feed" role="log" aria-live="polite" aria-atomic="false" aria-label={COPY.feedLabel} tabIndex={0} onScroll={onScroll}>
        {parsed.length === 0 ? (
          <p className="log-feed__empty">{COPY.feedEmpty}</p>
        ) : (
          parsed.map((l, i) => (
            <div key={i} className={`log-line${l.isError ? " log-line--error" : ""}`}>
              <span className={`log-line__tag log-tag--${l.tag}`}>{l.tag}</span>
              <span className="log-line__msg">{l.message}</span>
            </div>
          ))
        )}
        <div className="log-line" aria-hidden="true">
          <span />
          <span className="log-cursor">▍</span>
        </div>
      </div>
    </section>
  );
}

function useElapsed(startedAtIso: string): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return fmtElapsed(now - new Date(startedAtIso).getTime());
}
