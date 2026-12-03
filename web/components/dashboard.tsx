"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ErrorPanel } from "./error-panel";
import { StartCycleCard } from "./start-cycle-card";
import { Icon, SegmentBar, ShortId } from "./ui";
import type { CycleSummary } from "@/lib/history-types";
import type { CheckResult, DiagnosticsReport } from "@/lib/diagnostics-shared";
import { cycleDurationMs, greeting, healthRows, lastFullCycle, outcomeSentence, stageBar } from "@/lib/dashboard";
import { fmtDayMonthUtc, plural } from "@/lib/format";
import { formatDuration } from "@/lib/history-layout";
import { MODE_LABEL } from "@/lib/results-constants";
import type { ActiveRun, RunStatus } from "@/lib/types";

const POLL_MS = 3000;

export function Dashboard() {
  const router = useRouter();
  const [active, setActive] = useState<ActiveRun | null>(null);
  const [runStatus, setRunStatus] = useState<RunStatus | null>(null);
  const [cycles, setCycles] = useState<CycleSummary[] | null>(null);
  const [results, setResults] = useState<CheckResult[] | null>(null);
  const [hello, setHello] = useState("Welcome");

  useEffect(() => {
    setHello(greeting());
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/workflow/active")
      .then((r) => r.json())
      .then((d: ActiveRun) => !cancelled && setActive(d))
      .catch(() => !cancelled && setActive({ active: false }));
    fetch("/api/history?limit=50")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { cycles: CycleSummary[] } | null) => !cancelled && setCycles(d?.cycles ?? []))
      .catch(() => !cancelled && setCycles([]));
    fetch("/api/diagnostics")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { report: DiagnosticsReport | null } | null) => !cancelled && setResults(d?.report?.results ?? []))
      .catch(() => !cancelled && setResults([]));
    return () => {
      cancelled = true;
    };
  }, []);

  const runningId = active?.active === true ? (active.cycleId ?? null) : null;

  useEffect(() => {
    if (!runningId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/workflow/${runningId}/status`);
        if (!res.ok) return;
        const data: RunStatus = await res.json();
        if (cancelled) return;
        setRunStatus(data);
        // The run finished while the dashboard was open: drop the "running" card.
        if (data.endedAt || (data.failed && !data.processAlive)) setActive({ active: false });
      } catch {
        /* best-effort card */
      }
    };
    void poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [runningId]);

  const last = cycles ? lastFullCycle(cycles) : null;
  const lastMs = last ? cycleDurationMs(last) : null;

  return (
    <main className="page">
      <div className="page-head">
        <div className="page-head__text">
          <h1>{hello}</h1>
          <p>Start a remediation cycle, or pick up where the last one left off.</p>
        </div>
      </div>

      {active?.active === "stalled" ? (
        <ErrorPanel error="A previous run stalled (process died but DB row exists)." isStalled cycleId={active.cycleId} />
      ) : null}

      <div className="split split--dashboard">
        <StartCycleCard
          onStartSuccess={(cycleId) => router.push(`/run/${encodeURIComponent(cycleId)}`)}
          lastCycleTook={lastMs !== null ? formatDuration(lastMs) : null}
        />

        <aside className="stack" aria-label="Status">
          {runningId ? <RunningNowCard cycleId={runningId} status={runStatus} /> : null}
          {last ? <LastCycleCard cycle={last} /> : null}
          {results && results.length > 0 ? <HealthCard results={results} /> : null}
        </aside>
      </div>
    </main>
  );
}

function RunningNowCard({ cycleId, status }: { cycleId: string; status: RunStatus | null }) {
  const bar = status ? stageBar(status.mode, status.stage) : null;
  return (
    <Link href={`/run/${encodeURIComponent(cycleId)}`} className="card card--link card--running">
      <span className="eyebrow eyebrow--accent">
        <span className="dot dot--accent dot--pulse" aria-hidden="true" />
        Running now
      </span>
      <div className="card__line">
        {status ? MODE_LABEL[status.mode] : "Cycle"} <ShortId id={cycleId} className="muted-text" />
      </div>
      {bar ? <SegmentBar filled={bar.current} total={bar.total} label={`Stage ${bar.current} of ${bar.total}`} /> : null}
      <span className="card__cta">
        Watch live <Icon name="arrow-right" size={14} />
      </span>
    </Link>
  );
}

function LastCycleCard({ cycle }: { cycle: CycleSummary }) {
  return (
    <Link href={`/history/${encodeURIComponent(cycle.id)}`} className="card card--link">
      <span className="eyebrow">Last full cycle</span>
      <div className="card__line">{outcomeSentence(cycle)}</div>
      <div className="meta-line">
        {fmtDayMonthUtc(cycle.startedAt)} · <ShortId id={cycle.id} />
        {cycle.epicKey ? <> · {cycle.epicKey}</> : null}
        {cycle.ticketTotal > 0 ? <> · {plural(cycle.ticketTotal, "ticket")}</> : null}
      </div>
    </Link>
  );
}

function HealthCard({ results }: { results: CheckResult[] }) {
  const rows = healthRows(results);
  return (
    <section className="card health-card" aria-label="System health">
      <div className="health-card__head">
        <span className="eyebrow">System health</span>
        <Link href="/settings#integrations">Details</Link>
      </div>
      <ul className="health-list">
        {rows.map((r) => (
          <li key={r.key} className="health-row">
            <span className="health-row__icon">
              {r.tone === "ok" ? (
                <span className="text-success"><Icon name="check" size={16} strokeWidth={2.5} /></span>
              ) : (
                <span className={`dot dot--${r.tone}`} aria-hidden="true" />
              )}
            </span>
            <span>{r.text}</span>
            {r.action ? (
              <Link href="/settings#integrations" className="health-row__action">
                {r.action}
              </Link>
            ) : (
              <span className="health-row__caption">{r.caption}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
