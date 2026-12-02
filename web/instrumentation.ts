// Next.js loads this file automatically (stable in Next 15; no config flag needed).
// It is compiled for both the Node.js and edge runtimes, so everything that touches
// Node-only modules lives in instrumentation-node.ts, imported only inside the inline
// NEXT_RUNTIME check below (the pattern the Next.js docs prescribe).
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    try {
      const { startDiagnosticsOnBoot } = await import("./instrumentation-node");
      startDiagnosticsOnBoot();
    } catch (err) {
      console.warn("[diagnostics] could not start startup run:", err instanceof Error ? err.message : String(err));
    }
  }
}
