import { describe, expect, it } from "vitest";
import type * as Web from "./diagnostics-shared";
import type * as Src from "../../src/diagnostics/types";

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
function assertTrue<_T extends true>(): void {
  /* compile-time only */
}

describe("web diagnostics types mirror src/diagnostics/types.ts", () => {
  it("are mutually assignable (drift fails typecheck/vitest)", () => {
    assertTrue<Mutual<Web.CheckId, Src.CheckId>>();
    assertTrue<Mutual<Web.Severity, Src.Severity>>();
    assertTrue<Mutual<Web.CheckStatus, Src.CheckStatus>>();
    assertTrue<Mutual<Web.FailureKind, Src.FailureKind>>();
    assertTrue<Mutual<Web.CheckResult, Src.CheckResult>>();
    assertTrue<Mutual<Web.DiagnosticsReport, Src.DiagnosticsReport>>();
    expect(true).toBe(true);
  });
});
