// Node.js-runtime-only half of instrumentation. It is loaded from instrumentation.ts
// inside an inline `NEXT_RUNTIME === "nodejs"` check so the edge bundle never sees
// node:child_process / node:fs (via lib/diagnostics).

/**
 * Kick off a diagnostics run when the web server starts. Fire-and-forget: it must
 * never throw and never delay server start.
 */
export function startDiagnosticsOnBoot(): void {
  // `next build` must not make real calls or send alerts.
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  const g = globalThis as { __forgeDiagnosticsStarted?: boolean };
  if (g.__forgeDiagnosticsStarted) return;
  g.__forgeDiagnosticsStarted = true;

  void import("./lib/diagnostics")
    .then(({ runDiagnosticsCli }) =>
      runDiagnosticsCli([]).then((outcome) => {
        if ("error" in outcome) {
          console.warn(`[diagnostics] startup run did not complete: ${outcome.error}`);
        }
      }),
    )
    .catch((err: unknown) => {
      console.warn(
        "[diagnostics] could not run the startup diagnostics:",
        err instanceof Error ? err.message : String(err),
      );
    });
}
