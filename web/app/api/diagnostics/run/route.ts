import { NextResponse } from "next/server";
import { createRunGuard, isSameOrigin, readCachedReport, runDiagnosticsCli } from "@/lib/diagnostics";

export const dynamic = "force-dynamic";

const guardedRun = createRunGuard({ run: () => runDiagnosticsCli([]) });

export async function POST(request: Request) {
  if (!isSameOrigin(request.headers.get("origin"), request.headers.get("host"))) {
    return NextResponse.json({ error: "forbidden_origin" }, { status: 403 });
  }
  const outcome = await guardedRun();
  if ("skipped" in outcome) return NextResponse.json({ report: readCachedReport() });
  if ("error" in outcome || outcome.exitCode !== 0) {
    const error = "error" in outcome ? outcome.error : "Diagnostics run failed";
    return NextResponse.json({ error }, { status: 500 });
  }
  return NextResponse.json({ report: readCachedReport() });
}
