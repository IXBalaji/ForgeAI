"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CycleHistory } from "@/lib/history-types";
import { resumableStepId } from "@/lib/history-layout";
import { createRequestGuard, shouldPoll } from "@/lib/history-polling";
import { CycleHeader } from "./cycle-header";
import { CycleSwimlane } from "./cycle-swimlane";
import { StepDetail } from "./step-detail";
import { TicketTimeline } from "./ticket-timeline";

const POLL_MS = 5000;

/** Client wrapper: shows one cycle's history and polls the API every 5 s while the cycle is running. */
export function CycleHistoryView({ initial }: { initial: CycleHistory }) {
  const [data, setData] = useState<CycleHistory>(initial);
  const [selectedId, setSelectedId] = useState<string | null>(null);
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

  const hasHistory = data.tickets.some((t) => t.transitions.length > 0);

  return (
    <main className="container">
      <p>
        <Link href="/history">← All cycles</Link>
      </p>
      <CycleHeader cycle={data.cycle} now={now} />
      {running ? (
        <p className="muted" role="status">
          This cycle is running — refreshing every 5 seconds.
          {refreshError ? " The last refresh failed; showing the previous data." : ""}
        </p>
      ) : null}

      <section aria-labelledby="timeline-heading">
        <h2 id="timeline-heading">Agent timeline</h2>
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
      </section>

      <section aria-labelledby="tickets-heading">
        <h2 id="tickets-heading">Tickets</h2>
        {data.tickets.length > 0 && !hasHistory ? (
          <p className="muted">No status history was recorded for this cycle; showing current ticket statuses.</p>
        ) : null}
        <TicketTimeline tickets={data.tickets} />
      </section>
    </main>
  );
}
