/**
 * GET /api/history — recent cycles (state, ticket counts), newest first.
 * Read-only. Optional ?limit= (1..200, default 50).
 */
import { NextResponse } from "next/server";
import { sanitizeLogLine } from "@/lib/sanitize";
import { listCycles } from "@/lib/history";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const raw = Number(new URL(request.url).searchParams.get("limit"));
  const limit = Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), 200) : 50;
  try {
    return NextResponse.json({ cycles: await listCycles(limit) });
  } catch (err) {
    console.error("[history] listCycles failed:", sanitizeLogLine(err instanceof Error ? err.message : String(err)));
    return NextResponse.json({ error: "Failed to load cycle history" }, { status: 500 });
  }
}
