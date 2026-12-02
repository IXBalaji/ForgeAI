/**
 * POST /api/workflow/:cycleId/resume
 *
 * Continue a failed cycle from the step that failed (same cycle, Epic and
 * tickets): spawns the same detached orchestrator child as the start route,
 * with `resume <cycleId> [--force]`. Body: { force?: boolean } (unknown fields
 * ignored; invalid JSON is treated as {}).
 *
 * This is a continuation of an existing cycle, so the diagnostics start gate
 * (evaluateStartGate) is deliberately NOT run.
 *
 * Returns:
 * - 202 { cycleId, pid, startedAt }
 * - 400 invalid cycleId, 404 unknown cycle
 * - 409 { error: "already_running", cycleId } when the single-run lock is held
 * - 409 { error: "resume_refused", reason } when the cycle cannot be resumed
 *   (no failure, completed, abandoned, or permanent error without force)
 */

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, requireDb } from "@/lib/db";
import { iterationCycles } from "@/lib/schema";
import { getActiveRun, clearActiveRun } from "@/lib/run-registry";
import { spawnOrchestrator } from "@/lib/process-runner";
import { canResumeCycle } from "@/lib/cycle-state";
import { parseResumeBody } from "@/lib/resume-request";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ cycleId: string }> },
) {
  const { cycleId } = await params;

  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cycleId)) {
    return NextResponse.json({ error: "Invalid cycleId format" }, { status: 400 });
  }
  if (!db) {
    return NextResponse.json(
      { error: "DATABASE_URL is required in the root .env file" },
      { status: 503 },
    );
  }

  let raw: unknown = {};
  try {
    raw = await request.json();
  } catch {
    // No body / invalid JSON — treat as {}.
  }
  const { force } = parseResumeBody(raw);

  // getActiveRun covers the advisory lock AND the spawn window (lock file
  // registered, child not yet holding the lock), like the start route.
  const activeRun = await getActiveRun();
  if (activeRun.active === true) {
    return NextResponse.json({ error: "already_running", cycleId: activeRun.cycleId }, { status: 409 });
  }
  // Stalled run (lock file left by a dead child): clean up the lock file only.
  if (activeRun.active === "stalled") {
    console.log(`[resume] Clearing the lock file of stalled run: cycleId=${activeRun.cycleId}`);
    await clearActiveRun(activeRun.cycleId);
  }

  const database = requireDb();
  const [cycle] = await database.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
  if (!cycle) {
    return NextResponse.json({ error: "Cycle not found", cycleId }, { status: 404 });
  }

  const verdict = canResumeCycle(cycle, { force });
  if (!verdict.ok) {
    return NextResponse.json({ error: "resume_refused", reason: verdict.reason }, { status: 409 });
  }

  let pid: number;
  try {
    pid = await spawnOrchestrator(cycleId, "full", { resume: { force } });
  } catch (err: unknown) {
    console.error("[resume] Failed to spawn orchestrator:", err);
    await clearActiveRun(cycleId);
    return NextResponse.json(
      {
        error: "Failed to spawn orchestrator",
        details: err instanceof Error ? err.message : String(err),
      },
      { status: 500 },
    );
  }

  return NextResponse.json({ cycleId, pid, startedAt: new Date().toISOString() }, { status: 202 });
}
