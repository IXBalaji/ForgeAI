"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Icon, ModeTag, PageHeader, ShortId, StateBadge } from "./ui";
import type { CycleState } from "@/lib/cycle-state";
import { distinctAgents, filterEntries, parseCycleLog, type LogEntry } from "@/lib/log-parse";
import { fmtShortWhenUtc, fmtTimeUtc } from "@/lib/format";
import { formatDuration } from "@/lib/history-layout";
import { CYCLE_ID_PATTERN } from "@/lib/results-constants";

interface LoggedCycle {
  cycleId: string;
  mode: string;
  startedAt: string;
  endedAt: string | null;
  state: CycleState;
}

const PAGE_SIZE = 10;

export function LogsView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const wanted = params.get("cycle");

  const [cycles, setCycles] = useState<LoggedCycle[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(1);

  useEffect(() => {
    fetch("/api/logs")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((data: { cycles: LoggedCycle[] }) => setCycles(data.cycles))
      .catch(() => setError("Failed to load cycles"));
  }, []);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (cycles ?? []).filter((c) => !q || c.cycleId.toLowerCase().includes(q));
  }, [cycles, filter]);

  // The selected cycle: the ?cycle= value (full id or the short 8-char form), else the newest.
  const selected = useMemo(() => {
    if (!cycles || cycles.length === 0) return null;
    if (wanted) {
      const hit = cycles.find((c) => c.cycleId === wanted) ?? cycles.find((c) => c.cycleId.startsWith(wanted));
      if (hit) return hit;
    }
    return cycles[0];
  }, [cycles, wanted]);

  // Jump to the page holding the selected cycle once, when the list first loads.
  useEffect(() => {
    if (!cycles || !selected) return;
    const idx = cycles.findIndex((c) => c.cycleId === selected.cycleId);
    if (idx >= 0) setPage(Math.floor(idx / PAGE_SIZE) + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on first load
  }, [cycles]);

  const select = (id: string) => router.replace(`${pathname}?cycle=${encodeURIComponent(id)}`, { scroll: false });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageCycles = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  return (
    <main className="page page--wide">
      <PageHeader title="Cycle logs" subtitle="Pick a cycle to read its agent output. Times are UTC." />

      {error ? (
        <p role="alert" className="notice notice--danger">
          {error}
        </p>
      ) : !cycles ? (
        <p className="muted-text" role="status">
          Loading…
        </p>
      ) : cycles.length === 0 ? (
        <p className="empty-state">No cycle logs recorded yet.</p>
      ) : (
        <div className="split split--logs">
          <section className="card card--flush cycle-picker" aria-label="Cycles">
            <div className="cycle-picker__filter">
              <label htmlFor="cycle-filter" className="visually-hidden">
                Filter cycles
              </label>
              <input
                id="cycle-filter"
                type="search"
                className="input"
                placeholder="Filter by cycle ID"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <nav aria-label="Cycles">
              {pageCycles.length === 0 ? (
                <p className="empty-state">No cycles match.</p>
              ) : (
                pageCycles.map((c) => {
                  const isSelected = selected?.cycleId === c.cycleId;
                  return (
                    <Link
                      key={c.cycleId}
                      href={`/logs?cycle=${encodeURIComponent(c.cycleId)}`}
                      replace
                      scroll={false}
                      className={`cycle-picker__item${isSelected ? " cycle-picker__item--selected" : ""}`}
                      aria-current={isSelected ? "true" : undefined}
                      onClick={(e) => {
                        e.preventDefault();
                        select(c.cycleId);
                      }}
                    >
                      <span className="cycle-picker__text">
                        <ShortId id={c.cycleId} className="cycle-picker__id" />
                        <span className="cycle-picker__when">{fmtShortWhenUtc(c.startedAt)}</span>
                      </span>
                      <ModeTag mode={c.mode} />
                    </Link>
                  );
                })
              )}
            </nav>
            <div className="pager">
              <button type="button" className="icon-btn" aria-label="Previous page" onClick={() => setPage(Math.max(1, currentPage - 1))} disabled={currentPage === 1}>
                <Icon name="chevron-left" size={14} />
              </button>
              <span className="pager__info">
                Page {currentPage} of {totalPages}
              </span>
              <button type="button" className="icon-btn" aria-label="Next page" onClick={() => setPage(Math.min(totalPages, currentPage + 1))} disabled={currentPage === totalPages}>
                <Icon name="chevron-right" size={14} />
              </button>
            </div>
          </section>

          {selected ? <LogPane key={selected.cycleId} cycle={selected} /> : null}
        </div>
      )}
    </main>
  );
}

function LogPane({ cycle }: { cycle: LoggedCycle }) {
  const [raw, setRaw] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!CYCLE_ID_PATTERN.test(cycle.cycleId)) return;
    let cancelled = false;
    fetch(`/api/logs/${cycle.cycleId}`)
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error ?? "Failed to load log");
        }
        return res.text();
      })
      .then((text) => !cancelled && setRaw(text))
      .catch((err: Error) => !cancelled && setError(err.message));
    return () => {
      cancelled = true;
    };
  }, [cycle.cycleId]);

  const entries: LogEntry[] = useMemo(() => (raw === null ? [] : parseCycleLog(raw)), [raw]);
  const agents = useMemo(() => distinctAgents(entries), [entries]);
  const errorCount = entries.filter((e) => e.level === "ERROR").length;
  const visible = useMemo(() => filterEntries(entries, { agent, errorsOnly, query }), [entries, agent, errorsOnly, query]);

  const download = () => {
    if (raw === null) return;
    const url = URL.createObjectURL(new Blob([raw], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `cycle-${cycle.cycleId}.log`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const durationMs = cycle.endedAt ? Date.parse(cycle.endedAt) - Date.parse(cycle.startedAt) : null;

  return (
    <section className="card card--flush log-pane" aria-label="Log output">
      <div className="log-pane__head">
        <div className="log-pane__title">
          <div className="log-pane__heading">
            Cycle <ShortId id={cycle.cycleId} className="log-pane__id" /> <StateBadge state={cycle.state} variant="pill" />
          </div>
          <div className="meta-line">
            <ModeTag mode={cycle.mode} /> · {fmtTimeUtc(cycle.startedAt)} → {cycle.endedAt ? fmtTimeUtc(cycle.endedAt) : "running"}
            {durationMs !== null ? ` · ${formatDuration(durationMs)}` : ""} ·{" "}
            <Link href={`/history/${encodeURIComponent(cycle.cycleId)}`}>Open cycle</Link>
          </div>
        </div>
        <button type="button" className="btn btn--secondary btn--sm" onClick={download} disabled={raw === null}>
          <Icon name="download" size={14} />
          Download
        </button>
      </div>

      <div className="log-pane__filters">
        <div className="chip-group" role="group" aria-label="Agent">
          <button type="button" className={`chip chip--sm${agent === null ? " chip--on" : ""}`} aria-pressed={agent === null} onClick={() => setAgent(null)}>
            All agents
          </button>
          {agents.map((a) => (
            <button key={a} type="button" className={`chip chip--sm${agent === a ? " chip--on" : ""}`} aria-pressed={agent === a} onClick={() => setAgent(agent === a ? null : a)}>
              {a}
            </button>
          ))}
        </div>
        <span className="log-pane__sep" aria-hidden="true" />
        <button
          type="button"
          className={`chip chip--sm chip--danger${errorsOnly ? " chip--on" : ""}`}
          aria-pressed={errorsOnly}
          onClick={() => setErrorsOnly((v) => !v)}
        >
          Errors only · {errorCount}
        </button>
        <label htmlFor="log-search" className="visually-hidden">
          Search logs
        </label>
        <input id="log-search" type="search" className="input input--sm log-pane__search" placeholder="Search logs" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>

      {error ? (
        <p role="alert" className="notice notice--danger log-pane__msg">
          {error}
        </p>
      ) : raw === null ? (
        <p className="muted-text log-pane__msg" role="status">
          Loading log…
        </p>
      ) : visible.length === 0 ? (
        <p className="empty-state">{entries.length === 0 ? "This log is empty." : "No log lines match these filters."}</p>
      ) : (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable region must be keyboard reachable
        <div className="log-table" role="log" aria-label={`Log for cycle ${cycle.cycleId.slice(0, 8)}`} tabIndex={0}>
          {visible.map((e, i) => (
            <div key={i} className={`log-row${e.level === "ERROR" ? " log-row--error" : ""}`}>
              <span className="log-row__time">{e.at ? fmtTimeUtc(e.at) : ""}</span>
              <span className="log-row__agent">{e.agent}</span>
              <span className={`log-row__level log-row__level--${e.level.toLowerCase()}`}>{e.level}</span>
              <span className="log-row__msg">{e.message}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
