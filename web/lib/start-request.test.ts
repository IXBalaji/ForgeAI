import { describe, expect, it } from "vitest";
import { buildStartRequestBody, describeStartConflict } from "./start-request";

describe("buildStartRequestBody", () => {
  it("normal start sends only the mode", () => {
    expect(buildStartRequestBody("full", "normal")).toEqual({ mode: "full" });
  });

  it("'Resume anyway (force)' sends force: true", () => {
    expect(buildStartRequestBody("full", "force")).toEqual({ mode: "full", force: true });
  });

  it("'Start fresh' sends startFresh: true", () => {
    expect(buildStartRequestBody("full", "fresh")).toEqual({ mode: "full", startFresh: true });
  });
});

describe("describeStartConflict", () => {
  it("incomplete_cycle_blocked → blocked cycle with its reason (the UI offers force / start fresh)", () => {
    expect(describeStartConflict({ error: "incomplete_cycle_blocked", cycleId: "c1", reason: "401 — fix the cause" })).toEqual({
      message: "Cannot continue the incomplete cycle c1: 401 — fix the cause",
      blocked: { cycleId: "c1", reason: "401 — fix the cause" },
    });
  });

  it("already_running → message only, no recovery actions", () => {
    expect(describeStartConflict({ error: "already_running", cycleId: "c2" })).toEqual({
      message: "A workflow is already running.",
      blocked: null,
    });
  });
});
