/**
 * GET /api/workflow/active
 *
 * Check if there's an active workflow run.
 *
 * Returns:
 * - { active: false } if no run is active
 * - { active: true, cycleId, startedAt } if a run is active (the orchestrator's
 *   advisory lock is held, or a just-spawned child has not taken it yet)
 * - { active: "stalled", cycleId, startedAt } if a lock file exists, the lock is
 *   free and the process is dead
 */

import { NextResponse } from "next/server";
import { getActiveRun, clearActiveRun } from "@/lib/run-registry";
import { db } from "@/lib/db";
import { iterationCycles } from "@/lib/schema";
import { deriveCycleState } from "@/lib/cycle-state";
import { eq } from "drizzle-orm";
import type { ActiveRun } from "@/lib/types";

export async function GET() {
  const activeRun = await getActiveRun();

  if (activeRun.active === false) {
    return NextResponse.json<ActiveRun>({ active: false });
  }

  if (activeRun.active === "stalled" && activeRun.cycleId && (await isLeftoverLock(activeRun.cycleId))) {
    // The run finished normally; only its lock file was left behind. Not a stall.
    await clearActiveRun(activeRun.cycleId);
    return NextResponse.json<ActiveRun>({ active: false });
  }

  if (activeRun.active === "stalled") {
    return NextResponse.json<ActiveRun>({
      active: "stalled",
      cycleId: activeRun.cycleId,
      startedAt: activeRun.startedAt,
    });
  }

  return NextResponse.json<ActiveRun>({
    active: true,
    cycleId: activeRun.cycleId,
    startedAt: activeRun.startedAt,
  });
}

/** True when the cycle's row shows it completed (ended, no failure, not abandoned). Read-only DB check. */
async function isLeftoverLock(cycleId: string): Promise<boolean> {
  if (!db) return false;
  try {
    const [row] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId)).limit(1);
    return !!row && deriveCycleState(row) === "completed";
  } catch {
    return false;
  }
}
