"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ErrorPanel } from "./error-panel";
import { LiveRun } from "./live-run";
import { RunResults } from "./run-results";
import { StageTracker } from "./stage-tracker";
import type { RunStatus } from "@/lib/types";
import type { CycleSummary } from "@/lib/history-types";
import { cycleDurationMs, lastFullCycle } from "@/lib/dashboard";
import { formatDuration } from "@/lib/history-layout";

type ViewState = "loading" | "running" | "completed" | "error";

const POLL_MS = 3000;
const MAX_RETRIES = 3;

/**
 * One run, live or finished: polls the status route while the cycle runs and
 * switches to the results view once it ends. Behaviour matches the old
 * dashboard state machine; only the route and presentation changed.
 */
export function RunView({ cycleId: initialCycleId }: { cycleId: string }) {
  const router = useRouter();
  const [cycleId, setCycleId] = useState(initialCycleId);
  const [viewState, setViewState] = useState<ViewState>("loading");
  const [status, setStatus] = useState<RunStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastTook, setLastTook] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/history?limit=50")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { cycles: CycleSummary[] } | null) => {
        if (cancelled || !d) return;
        const last = lastFullCycle(d.cycles.filter((c) => c.id !== cycleId));
        const ms = last ? cycleDurationMs(last) : null;
        setLastTook(ms !== null ? formatDuration(ms) : null);
      })
      .catch(() => {
        /* optional hint */
      });
    return () => {
      cancelled = true;
    };
  }, [cycleId]);

  // Poll status until the cycle completes or fails.
  useEffect(() => {
    if (viewState === "completed" || viewState === "error") return;
    // eslint-disable-next-line prefer-const -- assigned after poll is defined; poll clears it
    let timer: ReturnType<typeof setInterval> | undefined;
    let retries = 0;
    let cancelled = false;

    const poll = async () => {
      try {
        const response = await fetch(`/api/workflow/${cycleId}/status`);
        if (cancelled) return;
        if (!response.ok) {
          retries++;
          if (retries >= MAX_RETRIES) {
            setError(response.status === 404 ? "This cycle was not found." : "Failed to fetch status after multiple retries");
            setViewState("error");
            clearInterval(timer);
          }
          return;
        }
        retries = 0;
        const data: RunStatus = await response.json();
        if (cancelled) return;
        setStatus(data);
        if (data.endedAt || (data.failed && !data.processAlive)) {
          setViewState("completed");
          clearInterval(timer);
        } else {
          setViewState("running");
        }
      } catch (err) {
        retries++;
        if (retries >= MAX_RETRIES && !cancelled) {
          console.error("Failed to poll status:", err);
          setError(err instanceof Error ? err.message : "Network error while polling status");
          setViewState("error");
          clearInterval(timer);
        }
      }
    };

    void poll();
    timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [viewState, cycleId]);

  // A resumed cycle restarts polling for the same (or the returned) cycle id.
  const handleResumeSuccess = (id: string) => {
    setCycleId(id);
    setStatus(null);
    setError(null);
    setViewState("loading");
  };

  if (viewState === "loading") {
    return (
      <main className="page">
        <p className="muted-text" role="status">Loading run…</p>
      </main>
    );
  }

  if (viewState === "error") {
    return (
      <main className="page">
        <ErrorPanel error={error || "Unknown error"} />
        <div>
          <Link href="/" className="btn btn--secondary">Back to dashboard</Link>
        </div>
      </main>
    );
  }

  if (viewState === "running" && status) {
    return <LiveRun status={status} lastCycleTook={lastTook} />;
  }

  if (viewState === "completed" && status) {
    return (
      <main className="page">
        <RunResults
          status={status}
          onStartAnother={() => router.push("/")}
          onResumeSuccess={handleResumeSuccess}
          tracker={<StageTracker mode={status.mode} currentStage={status.stage} failed={status.failed} allDone={!status.failed} />}
        />
      </main>
    );
  }

  return null;
}
