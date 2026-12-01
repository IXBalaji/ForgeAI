// Next.js loads this file automatically (stable in Next 15; no config flag needed).
// Kick off a diagnostics run when the web server starts. Fire-and-forget: it must
// never throw and never delay server start.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  // `next build` must not make real calls or send alerts.
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  const g = globalThis as { __forgeDiagnosticsStarted?: boolean };
  if (g.__forgeDiagnosticsStarted) return;
  g.__forgeDiagnosticsStarted = true;

  try {
    const { runDiagnosticsCli } = await import("./lib/diagnostics");
    // Intentionally not awaited.
    void runDiagnosticsCli([])
      .then((outcome) => {
        if ("error" in outcome) {
          console.warn(`[diagnostics] startup run did not complete: ${outcome.error}`);
        }
      })
      .catch((err: unknown) => {
        console.warn("[diagnostics] startup run failed:", err instanceof Error ? err.message : String(err));
      });
  } catch (err) {
    console.warn("[diagnostics] could not start startup run:", err instanceof Error ? err.message : String(err));
  }
}
