/**
 * GET /api/history/[cycleId] — one cycle's summary, agent steps and per-ticket
 * status timelines. Read-only; error messages are sanitized by getCycleHistory.
 *
 * - 200 { cycle, steps, tickets }
 * - 404 unknown or malformed cycle id
 */
import { NextResponse } from "next/server";
import { sanitizeLogLine } from "@/lib/sanitize";
import { getCycleHistory, isValidCycleId } from "@/lib/history";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ cycleId: string }> }) {
  const { cycleId } = await params;
  if (!isValidCycleId(cycleId)) {
    return NextResponse.json({ error: "Cycle not found" }, { status: 404 });
  }
  try {
    const history = await getCycleHistory(cycleId);
    if (!history) return NextResponse.json({ error: "Cycle not found" }, { status: 404 });
    return NextResponse.json(history);
  } catch (err) {
    console.error(`[history] getCycleHistory(${cycleId}) failed:`, sanitizeLogLine(err instanceof Error ? err.message : String(err)));
    return NextResponse.json({ error: "Failed to load cycle history" }, { status: 500 });
  }
}
