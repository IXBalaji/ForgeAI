"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ConfirmationDialog } from "./confirmation-dialog";
import { Icon } from "./ui";
import type { DiagnosticsBlockedResponse, RunMode } from "@/lib/types";
import { formatFailureLine, getBlockingFailures, type DiagnosticsReport } from "@/lib/diagnostics-shared";
import { buildStartRequestBody, describeStartConflict, type BlockedCycle, type StartAction } from "@/lib/start-request";
import { RUN_DEPTH_OPTIONS } from "@/lib/results-constants";

interface StartCycleCardProps {
  onStartSuccess: (cycleId: string) => void;
  /** "Last full cycle took 11m 39s", when known. */
  lastCycleTook: string | null;
}

const NOT_CONFIGURED = "not configured";

/** Run-depth picker, "This run will" summary and the Start cycle action. Replaces the hero button and modal. */
export function StartCycleCard({ onStartSuccess, lastCycleTook }: StartCycleCardProps) {
  const [mode, setMode] = useState<RunMode>("full");
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocking, setBlocking] = useState<DiagnosticsBlockedResponse["failures"]>([]);
  // Incomplete previous cycle that failed permanently: offer force / start fresh.
  const [blockedCycle, setBlockedCycle] = useState<BlockedCycle | null>(null);
  const [freshDialogOpen, setFreshDialogOpen] = useState(false);

  const refreshReport = useCallback(async () => {
    try {
      const res = await fetch("/api/diagnostics");
      if (!res.ok) return;
      const data: { report: DiagnosticsReport | null } = await res.json();
      // A missing report leaves the button enabled; the start route is authoritative.
      if (!data.report) return;
      setBlocking(getBlockingFailures(data.report));
    } catch {
      /* best-effort */
    }
  }, []);

  useEffect(() => {
    void refreshReport();
  }, [refreshReport]);

  const isBlocked = blocking.length > 0;

  const startRun = async (action: StartAction) => {
    setIsStarting(true);
    setError(null);
    try {
      const response = await fetch("/api/workflow/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildStartRequestBody(action === "normal" ? mode : "full", action)),
      });

      if (response.status === 409) {
        const conflict = describeStartConflict(await response.json());
        setBlockedCycle(conflict.blocked);
        setError(conflict.message);
        return;
      }

      if (response.status === 503) {
        const data = await response.json().catch(() => null);
        if (data?.error === "diagnostics_failed" && Array.isArray(data.failures)) {
          const failures = data.failures as DiagnosticsBlockedResponse["failures"];
          setBlocking(failures);
          void refreshReport();
          setError(`Cannot start: ${failures.map((f) => formatFailureLine(f)).join("; ")}`);
          return;
        }
        setError("Failed to start workflow");
        return;
      }

      if (!response.ok) {
        const data = await response.json().catch(() => null);
        setError(data?.error || "Failed to start workflow");
        return;
      }

      const data = await response.json();
      setBlockedCycle(null);
      setFreshDialogOpen(false);
      onStartSuccess(data.cycleId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setIsStarting(false);
      setFreshDialogOpen(false);
    }
  };

  const targetUrl = process.env.TARGET_FRONTEND_URL || NOT_CONFIGURED;
  const projectKey = process.env.PROJECT_KEY || NOT_CONFIGURED;
  const repo = process.env.GITHUB_OWNER && process.env.GITHUB_REPO ? `${process.env.GITHUB_OWNER}/${process.env.GITHUB_REPO}` : NOT_CONFIGURED;
  const qaBranch = process.env.GITHUB_QA_BRANCH || NOT_CONFIGURED;

  const rows: Array<{ label: string; value: string }> = [{ label: "Scan", value: targetUrl }];
  if (mode !== "scan") rows.push({ label: "Create tickets in", value: projectKey });
  if (mode === "full") {
    rows.push({ label: "Commit fixes to", value: repo });
    rows.push({ label: "Review, then deploy to", value: qaBranch });
  }

  return (
    <section className="card start-card" aria-labelledby="start-heading">
      <h2 id="start-heading" className="card__title">Start a new cycle</h2>

      <div className="field-group">
        <span className="field-label" id="depth-label">Run depth</span>
        <div className="depth-options" role="radiogroup" aria-labelledby="depth-label">
          {RUN_DEPTH_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={mode === option.value}
              className={`depth-option${mode === option.value ? " depth-option--selected" : ""}`}
              onClick={() => setMode(option.value)}
              disabled={isStarting}
            >
              <span className="depth-option__name">{option.label}</span>
              <span className="depth-option__desc">{option.short}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="run-summary">
        <div className="run-summary__head">
          <span>This run will</span>
          <Link href="/settings">Edit targets</Link>
        </div>
        {rows.map((r) => (
          <div key={r.label} className="run-summary__row">
            <span className="run-summary__label">{r.label}</span>
            <span className="mono run-summary__value">{r.value}</span>
          </div>
        ))}
      </div>

      {isBlocked ? (
        <p role="alert" className="notice notice--danger">
          <Icon name="alert" size={18} />
          <span>
            Cannot start: a required service failed its check. {blocking.map((f) => formatFailureLine(f)).join("; ")}{" "}
            <Link href="/settings#integrations">Re-run diagnostics in Settings</Link>
          </span>
        </p>
      ) : null}

      {error && !isBlocked ? (
        <div role="alert" className="notice notice--danger">
          <Icon name="alert" size={18} />
          <div className="notice__body">
            <p>{error}</p>
            {blockedCycle ? (
              <div className="notice__actions">
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => void startRun("force")} disabled={isStarting}>
                  Resume anyway (force)
                </button>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => setFreshDialogOpen(true)} disabled={isStarting}>
                  Start fresh
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="start-card__footer">
        {lastCycleTook ? <span className="muted-text">Last full cycle took {lastCycleTook}</span> : <span />}
        <button
          type="button"
          className="btn btn--primary btn--lg"
          onClick={() => void startRun("normal")}
          disabled={isBlocked || isStarting}
          aria-describedby={isBlocked ? "start-blocked-hint" : undefined}
        >
          {isStarting ? "Starting…" : "Start cycle"}
          {isStarting ? null : <Icon name="arrow-right" />}
        </button>
        {isBlocked ? (
          <span id="start-blocked-hint" className="visually-hidden">
            Starting is disabled because a required service failed its check.
          </span>
        ) : null}
      </div>

      <ConfirmationDialog
        isOpen={freshDialogOpen && blockedCycle !== null}
        mode="full"
        onModeChange={() => {}}
        onCancel={() => setFreshDialogOpen(false)}
        onConfirm={() => void startRun("fresh")}
        isStarting={isStarting}
        title="Start a fresh cycle"
        notice={
          blockedCycle ? (
            <p>
              This abandons cycle <code>{blockedCycle.cycleId}</code>: its Epic is closed as abandoned and its tickets are left as they
              are. A new cycle with new tickets starts.
            </p>
          ) : undefined
        }
        confirmLabel="Abandon and start fresh"
        lockMode
      />
    </section>
  );
}
