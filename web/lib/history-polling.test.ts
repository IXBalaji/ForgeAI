import { describe, expect, it } from "vitest";
import { createRequestGuard, shouldPoll } from "./history-polling";

describe("shouldPoll", () => {
  it("polls only a running cycle with no request in flight", () => {
    expect(shouldPoll("running", false)).toBe(true);
    expect(shouldPoll("running", true)).toBe(false);
    for (const s of ["completed", "failed", "abandoned"] as const) expect(shouldPoll(s, false)).toBe(false);
  });
});

describe("createRequestGuard", () => {
  it("reports in-flight between begin and finish", () => {
    const g = createRequestGuard();
    expect(g.inFlight()).toBe(false);
    const a = g.begin();
    expect(g.inFlight()).toBe(true);
    expect(g.isCurrent(a.seq)).toBe(true);
    g.finish(a.seq);
    expect(g.inFlight()).toBe(false);
  });

  it("ignores a stale response when a newer request was started", () => {
    const g = createRequestGuard();
    const a = g.begin();
    const b = g.begin();
    expect(g.isCurrent(a.seq)).toBe(false);
    expect(g.isCurrent(b.seq)).toBe(true);
    g.finish(a.seq); // stale finish must not free the slot of the newer request
    expect(g.inFlight()).toBe(true);
  });

  it("abort cancels the signal, invalidates the response and frees the slot", () => {
    const g = createRequestGuard();
    const a = g.begin();
    g.abort();
    expect(a.signal.aborted).toBe(true);
    expect(g.isCurrent(a.seq)).toBe(false);
    expect(g.inFlight()).toBe(false);
  });
});
