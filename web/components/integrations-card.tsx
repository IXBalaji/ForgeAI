"use client";

import { useEffect, useState } from "react";
import { Icon } from "./ui";
import { formatCheckedAgo, isStale, type CheckResult, type DiagnosticsReport } from "@/lib/diagnostics-shared";

type PanelMessage = { type: "success" | "error"; text: string };

/** Tile for a healthy service: name, green OK and the check's one-line message. */
function ServiceTile({ r }: { r: CheckResult }) {
  return (
    <li className="service-tile">
      <div className="service-tile__top">
        {r.label}
        <span className="service-tile__ok">
          <Icon name="check" size={13} strokeWidth={3} />
          OK
        </span>
      </div>
      <div className="service-tile__msg">{r.message}</div>
    </li>
  );
}

/** Warning row for an unhealthy service, with the reason and what to do about it. */
function ProblemRow({ r }: { r: CheckResult }) {
  const status = r.status === "not_configured" ? "not configured" : "check failed";
  return (
    <li className="problem-row">
      <span className="dot dot--warning dot--lg" aria-hidden="true" />
      <div className="problem-row__body">
        <div className="problem-row__title">
          {r.label}
          <span className="problem-row__status">
            {r.severity === "critical" ? "Required" : "Optional"} · {status}
          </span>
        </div>
        <div className="muted-text small">
          {r.message}
          {r.failureKind ? ` (${r.failureKind})` : ""}
        </div>
      </div>
    </li>
  );
}

export function IntegrationsCard() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState<PanelMessage | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/diagnostics")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { report: DiagnosticsReport | null } | null) => {
        if (!cancelled) setReport(data?.report ?? null);
      })
      .catch(() => {
        if (!cancelled) setMessage({ type: "error", text: "Failed to load diagnostics." });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleRun = async () => {
    setRunning(true);
    setMessage(null);
    try {
      const res = await fetch("/api/diagnostics/run", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.report) {
        setMessage({ type: "error", text: "Diagnostics run failed." });
        return;
      }
      setReport(data.report as DiagnosticsReport);
      setMessage({ type: "success", text: "Diagnostics updated." });
    } catch {
      setMessage({ type: "error", text: "Diagnostics run failed." });
    } finally {
      setRunning(false);
    }
  };

  const results = report?.results ?? [];
  const ok = results.filter((r) => r.status === "ok");
  const problems = results.filter((r) => r.status !== "ok");
  const required = ok.filter((r) => r.severity === "critical");
  const optional = ok.filter((r) => r.severity === "optional");

  return (
    <section id="integrations" className="card settings-card" aria-labelledby="integrations-heading">
      <div className="settings-card__head">
        <div>
          <h2 id="integrations-heading" className="card__title">Integrations</h2>
          <p className="muted-text">
            {report ? (
              <>
                {ok.length} of {results.length} connected · checked {formatCheckedAgo(report)}
                {isStale(report) ? " (may be out of date)" : ""}
              </>
            ) : loading ? (
              "Loading diagnostics…"
            ) : (
              "No diagnostics have been run yet."
            )}
          </p>
        </div>
        <button type="button" className="btn btn--secondary" onClick={handleRun} disabled={running}>
          <Icon name="refresh" size={14} />
          {running ? "Running…" : "Run checks again"}
        </button>
      </div>

      {message ? (
        <div role="status" className={`notice ${message.type === "success" ? "notice--success" : "notice--danger"}`}>
          {message.text}
        </div>
      ) : null}

      {problems.length > 0 ? (
        <ul className="problem-list" aria-label="Services that need attention">
          {problems.map((r) => (
            <ProblemRow key={r.id} r={r} />
          ))}
        </ul>
      ) : null}

      {required.length > 0 ? (
        <>
          <h3 className="eyebrow">Required</h3>
          <ul className="service-grid">
            {required.map((r) => (
              <ServiceTile key={r.id} r={r} />
            ))}
          </ul>
        </>
      ) : null}

      {optional.length > 0 ? (
        <>
          <h3 className="eyebrow">Optional</h3>
          <ul className="service-grid">
            {optional.map((r) => (
              <ServiceTile key={r.id} r={r} />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
