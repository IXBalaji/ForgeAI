import { NextResponse } from "next/server";
import { isSameOrigin, parseTestAlertChannels, runDiagnosticsCli } from "@/lib/diagnostics";

export const dynamic = "force-dynamic";

const RATE_LIMIT_MS = 60_000;
let lastCallAt = 0;

export async function POST(request: Request) {
  if (!isSameOrigin(request.headers.get("origin"), request.headers.get("host"))) {
    return NextResponse.json({ error: "forbidden_origin" }, { status: 403 });
  }
  const now = Date.now();
  const elapsed = now - lastCallAt;
  if (lastCallAt > 0 && elapsed < RATE_LIMIT_MS) {
    return NextResponse.json(
      { error: "rate_limited", retryAfterSeconds: Math.ceil((RATE_LIMIT_MS - elapsed) / 1000) },
      { status: 429 },
    );
  }
  lastCallAt = now;

  const outcome = await runDiagnosticsCli(["--test-alert"], undefined, { captureStdout: true });
  if ("error" in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: 500 });
  }
  if (outcome.exitCode !== 0 && outcome.exitCode !== 2) {
    return NextResponse.json({ error: "Test alert failed" }, { status: 500 });
  }
  // Prefer the CLI's per-channel result; fall back to the exit code alone.
  const channels = parseTestAlertChannels(outcome.stdout);
  const sent = channels ? channels.email || channels.slack === true : outcome.exitCode === 0;
  return NextResponse.json(channels ? { sent, channels } : { sent });
}
