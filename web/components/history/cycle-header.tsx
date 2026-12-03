"use client";

import { useState } from "react";
import Link from "next/link";
import type { CycleHistory } from "@/lib/history-types";
import { cycleHeadline, recoveredFailures } from "@/lib/cycle-stages";
import { fmtDateTimeUtc } from "@/lib/format";
import { buildStartRequestBody } from "@/lib/start-request";
import { MODE_LABEL } from "@/lib/results-constants";
import type { RunMode } from "@/lib/types";
import { Icon, StateBadge } from "../ui";

export { StateBadge };

export function CycleHeader({ data }: { data: CycleHistory }) {
  const { cycle, steps, tickets } = data;
  const recovered = recoveredFailures(steps);
  return (
    <header className="cycle-header">
      <Link href="/history" className="back-link">
        <Icon name="chevron-left" size={14} />
        All cycles
      </Link>
      <div className="page-head page-head--bottom">
        <div className="page-head__text">
          <div className="status-line">
            <StateBadge state={cycle.state} variant="pill" />
            <span className="mono" title="Full cycle id">
              {cycle.id}
            </span>
          </div>
          <h1 className="page-head__title--run">{cycleHeadline(cycle, tickets)}</h1>
          <p>
            {cycle.epicKey ? (
              <>
                Epic <span className="mono">{cycle.epicKey}</span> ·{" "}
              </>
            ) : null}
            {MODE_LABEL[cycle.mode as RunMode] ?? cycle.mode} · started <time dateTime={cycle.startedAt}>{fmtDateTimeUtc(cycle.startedAt)}</time>
            {recovered > 0 ? ` · ${recovered} step${recovered === 1 ? "" : "s"} failed and recovered` : ""}
          </p>
        </div>
        <div className="page-head__actions">
          <RerunButton mode={cycle.mode} />
        </div>
      </div>
    </header>
  );
}

/** Starts a new cycle in the same mode (the existing start route decides whether it continues an incomplete one). */
function RerunButton({ mode }: { mode: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rerun = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/workflow/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildStartRequestBody((mode === "scan" || mode === "triage" ? mode : "full") as RunMode, "normal")),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.cycleId) {
        setError(res.status === 409 ? "A workflow is already running or needs attention — start it from the dashboard." : (data?.error ?? "Failed to start a new cycle"));
        return;
      }
      // Full navigation keeps this component free of router context (it is also rendered statically in tests).
      window.location.assign(`/run/${encodeURIComponent(data.cycleId)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rerun">
      <button type="button" className="btn btn--primary" onClick={() => void rerun()} disabled={busy}>
        {busy ? "Starting…" : "Re-run cycle"}
      </button>
      {error ? (
        <p role="alert" className="rerun__error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
