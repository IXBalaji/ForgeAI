import { NextResponse } from "next/server";
import { readCachedReport, runDiagnosticsCli } from "@/lib/diagnostics";

export const dynamic = "force-dynamic";

export async function POST() {
  const outcome = await runDiagnosticsCli([]);
  if ("error" in outcome || outcome.exitCode !== 0) {
    const error = "error" in outcome ? outcome.error : "Diagnostics run failed";
    return NextResponse.json({ error }, { status: 500 });
  }
  return NextResponse.json({ report: readCachedReport() });
}
