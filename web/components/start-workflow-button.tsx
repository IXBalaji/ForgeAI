"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ConfirmationDialog } from "./confirmation-dialog";
import type { DiagnosticsBlockedResponse, RunMode } from "@/lib/types";
import {
  formatFailureLine,
  getBlockingFailures,
  type DiagnosticsReport,
} from "@/lib/diagnostics-shared";

interface StartWorkflowButtonProps {
  onStartSuccess: (cycleId: string) => void;
  onStartError: (error: string) => void;
}

export function StartWorkflowButton({
  onStartSuccess,
  onStartError,
}: StartWorkflowButtonProps) {
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [mode, setMode] = useState<RunMode>("full");
  const [blocking, setBlocking] = useState<DiagnosticsBlockedResponse["failures"]>([]);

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

  const handleClick = () => {
    setIsDialogOpen(true);
  };

  const handleCancel = () => {
    setIsDialogOpen(false);
  };

  const handleConfirm = async () => {
    setIsStarting(true);

    try {
      const response = await fetch("/api/workflow/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });

      if (response.status === 409) {
        const data = await response.json();
        onStartError(
          data.error === "incomplete_cycle_blocked"
            ? `Cannot continue the incomplete cycle: ${data.reason}`
            : data.error === "stalled"
              ? "A previous run stalled (process died but DB row exists). Manual recovery required."
              : "A workflow is already running."
        );
        setIsDialogOpen(false);
        setIsStarting(false);
        return;
      }

      if (response.status === 503) {
        const data = await response.json().catch(() => null);
        if (data?.error === "diagnostics_failed" && Array.isArray(data.failures)) {
          const failures = data.failures as DiagnosticsBlockedResponse["failures"];
          setBlocking(failures);
          void refreshReport();
          onStartError(
            `Cannot start: ${failures.map((f) => formatFailureLine(f)).join("; ")}`
          );
          setIsDialogOpen(false);
          setIsStarting(false);
          return;
        }
        onStartError("Failed to start workflow");
        setIsDialogOpen(false);
        setIsStarting(false);
        return;
      }

      if (!response.ok) {
        const data = await response.json();
        onStartError(data.error || "Failed to start workflow");
        setIsDialogOpen(false);
        setIsStarting(false);
        return;
      }

      const data = await response.json();
      onStartSuccess(data.cycleId);
      setIsDialogOpen(false);
      setIsStarting(false);
    } catch (err) {
      onStartError(
        err instanceof Error ? err.message : "Network error"
      );
      setIsDialogOpen(false);
      setIsStarting(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className="button-primary button-large"
        disabled={isBlocked}
        aria-describedby={isBlocked ? "start-blocked-error" : undefined}
      >
        Start Workflow
      </button>
      {isBlocked && (
        <p id="start-blocked-error" role="alert" className="start-blocked-error">
          <span aria-hidden="true">⚠ </span>
          Cannot start: a required service failed its check.{" "}
          {blocking.map((f) => formatFailureLine(f)).join("; ")}{" "}
          <Link href="/settings">Re-run diagnostics in Settings</Link>
        </p>
      )}
      <ConfirmationDialog
        isOpen={isDialogOpen}
        mode={mode}
        onModeChange={setMode}
        onCancel={handleCancel}
        onConfirm={handleConfirm}
        isStarting={isStarting}
      />
    </>
  );
}
