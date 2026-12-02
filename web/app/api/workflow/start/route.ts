/**
 * POST /api/workflow/start
 *
 * Start an orchestrator run. Body: { mode?, startFresh?, force? }.
 *
 * Guards:
 * - Check for an existing active run: the orchestrator's Postgres advisory
 *   lock (single-run guard), plus the .run/active.lock spawn-window file
 * - Incomplete cycles are continued, not duplicated: if the latest full-mode
 *   cycle crashed / failed / stalled (see lib/incomplete-cycle.ts), a full run
 *   continues it (`resume <id>`, same cycle, Epic and tickets) instead of
 *   creating a new cycle. A stalled cycle is first recorded as failed
 *   ("process_stalled", transient; endedAt left null). `startFresh: true`
 *   starts a new cycle whose child abandons the incomplete one (`--fresh`).
 *   `force: true` continues despite a permanent failure.
 * - Otherwise pre-insert the iteration_cycles row and spawn the orchestrator
 *   as a detached child process
 *
 * Returns:
 * - 202 { cycleId, pid, startedAt, continuedFromCycleId? } on success
 * - 409 { error: "already_running" | "stalled", cycleId, startedAt } if blocked
 * - 409 { error: "incomplete_cycle_blocked", cycleId, reason } if the
 *   incomplete cycle failed permanently and neither force nor startFresh is set
 */

import { NextResponse } from "next/server";
import { db, requireDb } from "@/lib/db";
import { iterationCycles } from "@/lib/schema";
import { eq } from "drizzle-orm";
import { getActiveRun, clearActiveRun } from "@/lib/run-registry";
import { spawnOrchestrator, spawnTestCommand } from "@/lib/process-runner";
import { evaluateStartGate } from "@/lib/diagnostics";
import { canContinue, findIncompleteCycle, recordStalledFailure } from "@/lib/incomplete-cycle";
import type {
  StartResponse,
  ConflictResponse,
  DiagnosticsBlockedResponse,
  IncompleteCycleBlockedResponse,
} from "@/lib/types";

const VALID_MODES = ["scan", "triage", "full"] as const;
type WorkflowMode = (typeof VALID_MODES)[number];

export async function POST(request: Request) {
  if (!db) {
    return NextResponse.json(
      { error: "DATABASE_URL is required in the root .env file" },
      { status: 503 },
    );
  }

  let mode: WorkflowMode = "full";
  let startFresh = false;
  let force = false;
  try {
    const body = await request.json();
    if (body && VALID_MODES.includes(body.mode)) {
      mode = body.mode;
    }
    startFresh = body?.startFresh === true;
    force = body?.force === true;
  } catch {
    // No body (or invalid JSON) — default to "full" for backward compatibility.
  }

  // Diagnostics gate: block before touching run state (no DB writes, no spawn).
  const gate = await evaluateStartGate();
  if (!gate.allowed) {
    return NextResponse.json<DiagnosticsBlockedResponse>(
      {
        error: "diagnostics_failed",
        failures: gate.failures.map((f) => ({
          id: f.id,
          label: f.label,
          failureKind: f.failureKind,
          message: f.message,
        })),
      },
      { status: 503 },
    );
  }

  const database = requireDb();
  // Check for an existing active run: advisory lock held (any run, web or
  // CLI) or a just-spawned child that has not taken the lock yet → 409.
  const activeRun = await getActiveRun();

  if (activeRun.active === true) {
    return NextResponse.json<ConflictResponse>(
      {
        error: "already_running",
        cycleId: activeRun.cycleId,
        startedAt: activeRun.startedAt,
      },
      { status: 409 },
    );
  }

  // Stalled run (lock file left by a dead child): clean up the lock file only.
  // The cycle itself is NOT marked ended — a crashed cycle is incomplete, and
  // is continued (or abandoned on startFresh) below.
  if (activeRun.active === "stalled") {
    console.log(
      `[start] Clearing the lock file of stalled run: cycleId=${activeRun.cycleId}`,
    );
    await clearActiveRun(activeRun.cycleId);
  }

  // No run is alive (lock free, no live spawn), so every unended row belongs
  // to a dead process. Ghost rows are closed; the latest incomplete full-mode
  // cycle (if any) is returned.
  const incomplete = await findIncompleteCycle(database);

  if (incomplete && mode === "full" && !startFresh) {
    const verdict = canContinue(incomplete, { force });
    if (!verdict.ok) {
      return NextResponse.json<IncompleteCycleBlockedResponse>(
        { error: "incomplete_cycle_blocked", cycleId: incomplete.id, reason: verdict.reason },
        { status: 409 },
      );
    }
    if (!incomplete.failedNode) {
      console.log(`[start] Cycle ${incomplete.id} stalled — recording it as failed step "process_stalled" and continuing it.`);
      await recordStalledFailure(database, incomplete.id);
    } else {
      console.log(`[start] Continuing incomplete cycle ${incomplete.id} (failed step ${incomplete.failedNode}).`);
    }

    let pid: number;
    try {
      pid = await spawnOrchestrator(incomplete.id, "full", { resume: { force } });
    } catch (err: unknown) {
      // The cycle stays incomplete (not ended) so a later start continues it.
      console.error("[start] Failed to spawn orchestrator (continue):", err);
      await clearActiveRun(incomplete.id);
      return NextResponse.json(
        {
          error: "Failed to spawn orchestrator",
          details: err instanceof Error ? err.message : String(err),
        },
        { status: 500 },
      );
    }
    return NextResponse.json<StartResponse>(
      {
        cycleId: incomplete.id,
        pid,
        startedAt: new Date().toISOString(),
        continuedFromCycleId: incomplete.id,
      },
      { status: 202 },
    );
  }

  // startFresh with an incomplete cycle: the child abandons it (`--fresh`:
  // Epic closed "abandoned", endedAt set, tickets untouched) before running.
  const abandonIncomplete = mode === "full" && startFresh && !!incomplete;

  // Pre-insert the iteration_cycles row
  const [cycle] = await database
    .insert(iterationCycles)
    .values({
      cycleNumber: 0,
      openIssueCount: 0,
      mode,
    })
    .returning();

  if (!cycle) {
    return NextResponse.json(
      { error: "Failed to create iteration_cycles row" },
      { status: 500 },
    );
  }

  // Spawn the orchestrator (or test command in dev mode if requested)
  const url = new URL(request.url);
  const useTestCommand = url.searchParams.get("test") === "true";

  let pid: number;

  try {
    if (useTestCommand && process.env.NODE_ENV !== "production") {
      pid = await spawnTestCommand(cycle.id);
    } else {
      pid = await spawnOrchestrator(cycle.id, mode, abandonIncomplete ? { fresh: true } : {});
    }
  } catch (err: unknown) {
    console.error("[start] Failed to spawn orchestrator:", err);
    // Clean up the pre-inserted cycle row so it doesn't become an orphan
    await database
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(eq(iterationCycles.id, cycle.id));
    await clearActiveRun(cycle.id);
    return NextResponse.json(
      {
        error: "Failed to spawn orchestrator",
        details: err instanceof Error ? err.message : String(err),
      },
      { status: 500 },
    );
  }

  return NextResponse.json<StartResponse>(
    {
      cycleId: cycle.id,
      pid,
      startedAt: cycle.startedAt.toISOString(),
    },
    { status: 202 },
  );
}
