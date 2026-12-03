"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { CycleSummary } from "@/lib/history-types";
import type { RunStatus } from "@/lib/types";
import { findLongCycles, STAGE_NAME } from "@/lib/cycle-stages";
import { stageBar } from "@/lib/dashboard";
import { fmtDateTimeUtc } from "@/lib/format";
import { formatDuration } from "@/lib/history-layout";
import { MODE_LABEL } from "@/lib/results-constants";
import { CycleList } from "./cycle-list";
import { Icon, PageHeader, SegmentBar, ShortId } from "../ui";

const PAGE_SIZE = 50;
const POLL_MS = 5000;

const MODE_FILTERS: Array<{ value: string; label: string }> = [
  { value: "all", label: "All modes" },
  { value: "full", label: MODE_LABEL.full },
  { value: "triage", label: MODE_LABEL.triage },
  { value: "scan", label: MODE_LABEL.scan },
];

const RANGES: Array<{ value: string; label: string; days: number | null }> = [
  { value: "90", label: "Last 90 days", days: 90 },
  { value: "30", label: "Last 30 days", days: 30 },
  { value: "7", label: "Last 7 days", days: 7 },
  { value: "all", label: "All time", days: null },
];

export function HistoryView({ cycles }: { cycles: CycleSummary[] }) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState("all");
  const [withTickets, setWithTickets] = useState(false);
  const [range, setRange] = useState("all");
  const [onlyLong, setOnlyLong] = useState(false);
  const [visible, setVisible] = useState(PAGE_SIZE);
  const [now] = useState(() => Date.now());

  const running = cycles.find((c) => c.state === "running") ?? null;
  const long = useMemo(() => findLongCycles(cycles), [cycles]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const days = RANGES.find((r) => r.value === range)?.days ?? null;
    const cutoff = days === null ? null : now - days * 86_400_000;
    const longIds = new Set(long.map((c) => c.id));
    return cycles.filter((c) => {
      if (onlyLong && !longIds.has(c.id)) return false;
      if (mode !== "all" && c.mode !== mode) return false;
      if (withTickets && c.ticketTotal === 0) return false;
      if (cutoff !== null && Date.parse(c.startedAt) < cutoff) return false;
      if (q && !c.id.toLowerCase().includes(q) && !(c.epicKey ?? "").toLowerCase().includes(q)) return false;
      return true;
    });
  }, [cycles, query, mode, withTickets, range, onlyLong, long, now]);

  const shown = filtered.slice(0, visible);
  const longestMs = long.reduce((m, c) => Math.max(m, Date.parse(c.endedAt as string) - Date.parse(c.startedAt)), 0);

  return (
    <main className="page">
      <PageHeader
        title="Cycle history"
        subtitle="Every remediation cycle with its agent steps and ticket status history. Times are UTC."
        actions={
          <Link href="/" className="btn btn--primary">
            Start new cycle
          </Link>
        }
      />

      {running ? <RunningBanner cycle={running} /> : null}

      <div className="filters">
        <div className="search-field">
          <Icon name="search" />
          <label htmlFor="history-search" className="visually-hidden">
            Search cycles
          </label>
          <input id="history-search" type="search" placeholder="Search cycle ID or epic" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <div className="chip-group" role="group" aria-label="Mode">
          {MODE_FILTERS.map((m) => (
            <button key={m.value} type="button" className={`chip${mode === m.value ? " chip--on" : ""}`} aria-pressed={mode === m.value} onClick={() => setMode(m.value)}>
              {m.label}
            </button>
          ))}
        </div>
        <button type="button" className={`chip${withTickets ? " chip--on" : ""}`} aria-pressed={withTickets} onClick={() => setWithTickets((v) => !v)}>
          With tickets only
        </button>
        <span className="chip chip--select">
          <label htmlFor="history-range" className="visually-hidden">
            Date range
          </label>
          <select id="history-range" value={range} onChange={(e) => setRange(e.target.value)}>
            {RANGES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          <Icon name="chevron-down" size={12} />
        </span>
      </div>

      {long.length > 0 ? (
        <div className="notice notice--warning" role="status">
          <Icon name="clock" size={18} />
          <span>
            {long.length === 1 ? "1 cycle ran" : `${long.length} cycles ran`} for much longer than usual (longest {formatDuration(longestMs)}), which may mean{" "}
            {long.length === 1 ? "it was" : "they were"} stuck.
          </span>
          <button type="button" className="link-button notice__end" onClick={() => setOnlyLong((v) => !v)} aria-pressed={onlyLong}>
            {onlyLong ? "Show all cycles" : "Review them"}
          </button>
        </div>
      ) : null}

      <section className="card card--flush" aria-label="Cycles">
        <CycleList cycles={shown} emptyMessage={cycles.length === 0 ? "No cycles have been recorded yet." : "No cycles match these filters."} />
        <div className="table-foot">
          <span>
            Showing {shown.length} of {filtered.length} cycle{filtered.length === 1 ? "" : "s"}
          </span>
          {filtered.length > shown.length ? (
            <button type="button" className="btn btn--secondary btn--sm table-foot__end" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              Load older cycles
            </button>
          ) : null}
        </div>
      </section>
    </main>
  );
}

/** Pinned above the list while a cycle is alive and running. */
function RunningBanner({ cycle }: { cycle: CycleSummary }) {
  const [status, setStatus] = useState<RunStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/workflow/${cycle.id}/status`);
        if (res.ok && !cancelled) setStatus((await res.json()) as RunStatus);
      } catch {
        /* best-effort banner */
      }
    };
    void poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [cycle.id]);

  // A "running" row whose process is gone is a stalled cycle, not a live one.
  if (status && !status.processAlive) return null;
  const bar = status ? stageBar(status.mode, status.stage) : null;

  return (
    <Link href={`/run/${encodeURIComponent(cycle.id)}`} className="card card--link card--running banner">
      <span className="pill pill--accent">
        <span className="dot dot--accent dot--pulse" aria-hidden="true" />
        Running now
      </span>
      <div className="banner__main">
        <div className="card__line">
          {MODE_LABEL[cycle.mode as keyof typeof MODE_LABEL] ?? cycle.mode} <ShortId id={cycle.id} className="muted-text" />
        </div>
        <div className="meta-line">
          Started {fmtDateTimeUtc(cycle.startedAt)}
          {bar && status ? ` · step ${bar.current} of ${bar.total}: ${STAGE_NAME[status.stage]}` : ""}
        </div>
      </div>
      {bar ? (
        <div className="banner__bar">
          <SegmentBar filled={bar.current} total={bar.total} label={`Stage ${bar.current} of ${bar.total}`} />
        </div>
      ) : null}
      <span className="card__cta">
        Watch live <Icon name="arrow-right" size={14} />
      </span>
    </Link>
  );
}
