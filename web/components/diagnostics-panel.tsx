"use client";

import { useEffect, useState } from "react";
import {
  describeTestAlert,
  formatCheckedAgo,
  isStale,
  toTestAlertChannels,
  type CheckResult,
  type DiagnosticsReport,
} from "@/lib/diagnostics-shared";

type PanelMessage = { type: "success" | "error"; text: string };

const STATUS_LABEL: Record<CheckResult["status"], string> = {
  ok: "✓ OK",
  failed: "✗ Failed",
  not_configured: "⚠ Not configured",
};

function formatTime(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "unknown" : new Date(t).toLocaleString();
}

export function DiagnosticsPanel() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [alerting, setAlerting] = useState(false);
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

  const handleTestAlert = async () => {
    setAlerting(true);
    setMessage(null);
    try {
      const res = await fetch("/api/diagnostics/test-alert", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.status === 429) {
        const secs = Number(data?.retryAfterSeconds);
        setMessage({
          type: "error",
          text: Number.isFinite(secs)
            ? `Please wait ${secs} second${secs === 1 ? "" : "s"} before sending another test alert.`
            : "Please wait before sending another test alert.",
        });
      } else if (!res.ok) {
        setMessage({ type: "error", text: "Test alert failed." });
      } else {
        const channels = toTestAlertChannels(data?.channels);
        if (data?.sent) {
          setMessage({ type: "success", text: channels ? describeTestAlert(channels) : "Test alert sent." });
        } else {
          setMessage({ type: "error", text: channels ? describeTestAlert(channels) : "Test alert not delivered." });
        }
      }
    } catch {
      setMessage({ type: "error", text: "Test alert failed." });
    } finally {
      setAlerting(false);
    }
  };

  const stale = isStale(report);

  return (
    <div className="settings-card diagnostics-panel">
      <h2>System Diagnostics</h2>

      {loading ? (
        <p>Loading diagnostics...</p>
      ) : !report ? (
        <p className="diagnostics-panel__meta">No diagnostics have been run yet.</p>
      ) : (
        <>
          <p className="diagnostics-panel__meta">
            Last checked {formatCheckedAgo(report)}
            {stale && " (these results may be out of date)"}
          </p>
          <div className="diagnostics-table-wrap">
            <table className="diagnostics-table">
              <caption>Connectivity checks for external services</caption>
              <thead>
                <tr>
                  <th scope="col">Service</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Status</th>
                  <th scope="col">Message</th>
                  <th scope="col">Last run</th>
                </tr>
              </thead>
              <tbody>
                {report.results.map((r) => (
                  <tr key={r.id}>
                    <th scope="row">{r.label}</th>
                    <td>{r.severity === "critical" ? "Critical" : "Optional"}</td>
                    <td className={`diagnostics-status diagnostics-status--${r.status}`}>
                      {STATUS_LABEL[r.status]}
                    </td>
                    <td>
                      {r.message}
                      {r.failureKind ? ` (${r.failureKind})` : ""}
                    </td>
                    <td>{formatTime(r.ranAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {message && (
        <div
          role="status"
          className={`settings-message ${message.type === "success" ? "settings-message--success" : "settings-message--error"}`}
        >
          {message.text}
        </div>
      )}

      <div className="diagnostics-panel__actions">
        <button type="button" className="button-primary" onClick={handleRun} disabled={running}>
          {running ? "Running..." : "Run diagnostics"}
        </button>
        <button
          type="button"
          className="button-secondary"
          onClick={handleTestAlert}
          disabled={alerting}
        >
          {alerting ? "Sending..." : "Send test alert"}
        </button>
      </div>
    </div>
  );
}
