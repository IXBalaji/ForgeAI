/**
 * POST /api/workflow/start
 *
 * Start a new orchestrator run.
 *
 * Guards:
 * - Check for an existing active run: the orchestrator's Postgres advisory
 *   lock (single-run guard), plus the .run/active.lock spawn-window file
 * - Pre-insert the iteration_cycles row
 * - Spawn the orchestrator as a detached child process
 *
 * Returns:
 * - 202 { cycleId, pid, startedAt } on success
 * - 409 { error: "already_running" | "stalled", cycleId, startedAt } if blocked
 */

import { NextResponse } from "next/server";
import { db, requireDb } from "@/lib/db";
import { iterationCycles } from "@/lib/schema";
import { eq, isNull } from "drizzle-orm";
import { getActiveRun, clearActiveRun } from "@/lib/run-registry";
import { spawnOrchestrator, spawnTestCommand } from "@/lib/process-runner";
import { evaluateStartGate } from "@/lib/diagnostics";
import type {
  StartResponse,
  ConflictResponse,
  DiagnosticsBlockedResponse,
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
  try {
    const body = await request.json();
    if (body && VALID_MODES.includes(body.mode)) {
      mode = body.mode;
    }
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

  // Auto-recover stalled runs: process is dead, clean up lock file and mark DB row as ended
  if (activeRun.active === "stalled") {
    console.log(
      `[start] Auto-recovering stalled run: cycleId=${activeRun.cycleId}`,
    );
    await clearActiveRun(activeRun.cycleId);
    await database
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(eq(iterationCycles.id, activeRun.cycleId));
  }

  // Check for orphaned DB rows (ended_at IS NULL but no live process)
  const [existingCycle] = await database
    .select()
    .from(iterationCycles)
    .where(isNull(iterationCycles.endedAt))
    .limit(1);

  if (existingCycle) {
    // The lock-file check already passed (no live process), so this is an orphan — close it
    console.log(
      `[start] Auto-closing orphaned cycle: id=${existingCycle.id}`,
    );
    await db
      .update(iterationCycles)
      .set({ endedAt: new Date() })
      .where(eq(iterationCycles.id, existingCycle.id));
  }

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
      pid = await spawnOrchestrator(cycle.id, mode);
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
