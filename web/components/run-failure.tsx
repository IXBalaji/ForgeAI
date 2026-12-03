"use client";

import { useState } from "react";
import { ConfirmationDialog } from "./confirmation-dialog";
import { Icon } from "./ui";
import type { RunStatus } from "@/lib/types";
import { buildResumeRequestBody, resumeActionFor } from "@/lib/resume-request";

interface RunFailureProps {
  status: RunStatus;
  /** Called with the cycle id once the resume child was started. */
  onResumeSuccess: (cycleId: string) => void;
}

/**
 * Failed step (node, category, message, request id) of a cycle plus the resume
 * action: "Resume" for a non-permanent failure, "Resume anyway (force)" (after
 * a confirmation) for a permanent one. Nothing is offered for a running,
 * completed or abandoned cycle.
 */
export function RunFailure({ status, onResumeSuccess }: RunFailureProps) {
  const { failure } = status;
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!failure) return null;
  const action = resumeActionFor(failure, status.cycleState, status.processAlive);

  const resume = async (force: boolean) => {
    setIsResuming(true);
    setError(null);
    try {
      const res = await fetch(`/api/workflow/${status.cycleId}/resume`, {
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
      onResumeSuccess(status.cycleId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setIsResuming(false);
      setIsDialogOpen(false);
    }
  };

  return (
    <div role="alert" className="notice notice--danger">
      <Icon name="alert" size={18} />
      <div className="notice__body">
        <p>
          Failed at step <code>{failure.node}</code>
          {failure.category ? <> ({failure.category})</> : null}
          {failure.message ? <>: {failure.message}</> : null}
        </p>
        {failure.requestId ? (
          <p className="muted-text small">
            Request id: <span className="mono">{failure.requestId}</span>
          </p>
        ) : null}
        {error ? <p>{error}</p> : null}
        <div className="notice__actions">
          {action === "plain" ? (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => void resume(false)} disabled={isResuming}>
              {isResuming ? "Resuming..." : "Resume"}
            </button>
          ) : null}
          {action === "force" ? (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setIsDialogOpen(true)} disabled={isResuming}>
              Resume anyway (force)
            </button>
          ) : null}
        </div>
      </div>
      {action === "force" ? (
        <ConfirmationDialog
          isOpen={isDialogOpen}
          mode="full"
          onModeChange={() => {}}
          onCancel={() => setIsDialogOpen(false)}
          onConfirm={() => void resume(true)}
          isStarting={isResuming}
          title="Resume despite a permanent error"
          notice={
            <p>
              This failure was permanent. Fix the cause first (credentials, configuration or the request
              itself), then resume cycle <code>{status.cycleId}</code> from step <code>{failure.node}</code>.
            </p>
          }
          confirmLabel="Resume anyway"
          lockMode
        />
      ) : null}
    </div>
  );
}
