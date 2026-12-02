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
import {
  buildStartRequestBody,
  describeStartConflict,
  type BlockedCycle,
  type StartAction,
} from "@/lib/start-request";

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
  // Incomplete previous cycle that failed permanently: offer force / start fresh.
  const [blockedCycle, setBlockedCycle] = useState<BlockedCycle | null>(null);
  // What the confirmation dialog starts: a normal run, or "Start fresh".
  const [dialogAction, setDialogAction] = useState<StartAction>("normal");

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
    setDialogAction("normal");
    setIsDialogOpen(true);
  };

  const handleStartFreshClick = () => {
    setMode("full");
    setDialogAction("fresh");
    setIsDialogOpen(true);
  };

  const handleCancel = () => {
    setIsDialogOpen(false);
  };

  const handleConfirm = () => startRun(dialogAction);

  const startRun = async (action: StartAction) => {
    setIsStarting(true);

    try {
      const response = await fetch("/api/workflow/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildStartRequestBody(action === "normal" ? mode : "full", action)),
      });

      if (response.status === 409) {
        const conflict = describeStartConflict(await response.json());
        setBlockedCycle(conflict.blocked);
        onStartError(conflict.message);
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
      setBlockedCycle(null);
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
      {blockedCycle && (
        <div role="alert" className="start-blocked-error">
          <p>
            <span aria-hidden="true">⚠ </span>
            Cannot continue the incomplete cycle {blockedCycle.cycleId}: {blockedCycle.reason}
          </p>
          <button
            type="button"
            className="button-secondary"
            onClick={() => void startRun("force")}
            disabled={isStarting}
          >
            Resume anyway (force)
          </button>{" "}
          <button
            type="button"
            className="button-secondary"
            onClick={handleStartFreshClick}
            disabled={isStarting}
          >
            Start fresh
          </button>
        </div>
      )}
      <ConfirmationDialog
        isOpen={isDialogOpen}
        mode={mode}
        onModeChange={setMode}
        onCancel={handleCancel}
        onConfirm={handleConfirm}
        isStarting={isStarting}
        {...(dialogAction === "fresh" && blockedCycle
          ? {
              title: "Start a fresh cycle",
              notice: (
                <p>
                  This abandons cycle <code>{blockedCycle.cycleId}</code>: its Epic is closed as
                  abandoned and its tickets are left as they are. A new cycle with new tickets starts.
                </p>
              ),
              confirmLabel: "Abandon and start fresh",
              lockMode: true,
            }
          : {})}
      />
    </>
  );
}
