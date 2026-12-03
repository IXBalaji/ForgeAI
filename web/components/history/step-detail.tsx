"use client";

import { useEffect, useRef, useState } from "react";
import { ConfirmationDialog } from "../confirmation-dialog";
import { buildResumeRequestBody } from "@/lib/resume-request";
import { formatDuration, stepDurationMs } from "@/lib/history-layout";
import type { StepRow } from "@/lib/history-types";

interface StepDetailProps {
  step: StepRow;
  cycleId: string;
  now: number | null;
  /** Resume action for this step (from resumableStepId); null when none is offered. */
  resumeAction: "plain" | "force" | null;
  onClose: () => void;
  /** Called once the resume child was started. */
  onResumed: () => void;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** Detail panel of one step. Focus moves here on open; Escape or Close returns focus to the step. */
export function StepDetail({ step, cycleId, now, resumeAction, onClose, onResumed }: StepDetailProps) {
  const panelRef = useRef<HTMLElement>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    panelRef.current?.focus();
  }, [step.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !dialogOpen) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dialogOpen, onClose]);

  const resume = async (force: boolean) => {
    setResuming(true);
    setError(null);
    try {
      const res = await fetch(`/api/workflow/${encodeURIComponent(cycleId)}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildResumeRequestBody(force)),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(
          data?.reason ??
            (data?.error === "already_running" ? "A workflow is already running." : data?.error) ??
            "Failed to resume the cycle",
        );
        return;
      }
      onResumed();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setResuming(false);
      setDialogOpen(false);
    }
  };

  const dur = stepDurationMs(step, now);
  const tokens =
    step.inputTokens != null || step.outputTokens != null
      ? `${step.inputTokens ?? "?"} in / ${step.outputTokens ?? "?"} out`
      : null;

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      className="step-detail"
      aria-labelledby="step-detail-heading"
    >
      <div className="step-detail__header">
        <h3 id="step-detail-heading">
          {step.agent} · {step.node}
          {step.jiraKey ? ` · ${step.jiraKey}` : ""}
        </h3>
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
          Close details
        </button>
      </div>
      <dl className="step-detail__list">
        <Row label="Agent">{step.agent}</Row>
        <Row label="Node">{step.node}</Row>
        {step.jiraKey ? <Row label="Ticket">{step.jiraKey}</Row> : null}
        <Row label="Status">{step.status}</Row>
        <Row label="Attempt">{step.attempt}</Row>
        <Row label="Started">
          <time dateTime={step.startedAt}>{step.startedAt}</time>
        </Row>
        <Row label="Ended">{step.endedAt ? <time dateTime={step.endedAt}>{step.endedAt}</time> : "not ended"}</Row>
        <Row label="Duration">{dur !== null ? formatDuration(dur) : "unknown"}</Row>
        {step.errorCategory ? <Row label="Error category">{step.errorCategory}</Row> : null}
        {step.errorMessage ? (
          <Row label="Error message">
            <pre className="step-detail__error">{step.errorMessage}</pre>
          </Row>
        ) : null}
        {step.requestId ? <Row label="Request id"><code>{step.requestId}</code></Row> : null}
        {step.model ? <Row label="Model">{step.model}</Row> : null}
        {tokens ? <Row label="Tokens">{tokens}</Row> : null}
        {step.branch ? <Row label="Branch"><code>{step.branch}</code></Row> : null}
      </dl>
      {error ? <p role="alert">{error}</p> : null}
      {resumeAction === "plain" ? (
        <button type="button" className="btn btn--secondary" onClick={() => void resume(false)} disabled={resuming}>
          {resuming ? "Resuming..." : "Resume"}
        </button>
      ) : null}
      {resumeAction === "force" ? (
        <>
          <button type="button" className="btn btn--secondary" onClick={() => setDialogOpen(true)} disabled={resuming}>
            Resume anyway (force)
          </button>
          <ConfirmationDialog
            isOpen={dialogOpen}
            mode="full"
            onModeChange={() => {}}
            onCancel={() => setDialogOpen(false)}
            onConfirm={() => void resume(true)}
            isStarting={resuming}
            title="Resume despite a permanent error"
            notice={
              <p>
                This failure was permanent. Fix the cause first (credentials, configuration or the request itself),
                then resume cycle <code>{cycleId}</code> from step <code>{step.node}</code>.
              </p>
            }
            confirmLabel="Resume anyway"
            lockMode
          />
        </>
      ) : null}
    </section>
  );
}
