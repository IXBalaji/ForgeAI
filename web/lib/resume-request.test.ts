import { describe, expect, it } from "vitest";
import { buildResumeRequestBody, parseResumeBody, resumeActionFor } from "./resume-request";

const failure = (category: string | null) => ({
  node: "fix", category, message: "m", requestId: null, failedAt: null,
});

describe("resume request helpers", () => {
  it("builds the body", () => {
    expect(buildResumeRequestBody(false)).toEqual({});
    expect(buildResumeRequestBody(true)).toEqual({ force: true });
  });

  it("parses the body leniently", () => {
    expect(parseResumeBody({ force: true })).toEqual({ force: true });
    expect(parseResumeBody({ force: "true", x: 1 })).toEqual({ force: false });
    expect(parseResumeBody(null)).toEqual({ force: false });
    expect(parseResumeBody("str")).toEqual({ force: false });
  });

  it("offers force for permanent, plain otherwise, nothing when not resumable", () => {
    expect(resumeActionFor(failure("permanent"), "failed", false)).toBe("force");
    expect(resumeActionFor(failure("transient"), "failed", false)).toBe("plain");
    expect(resumeActionFor(failure(null), "failed", false)).toBe("plain");
    expect(resumeActionFor(null, "failed", false)).toBeNull();
    expect(resumeActionFor(failure("transient"), "abandoned", false)).toBeNull();
    expect(resumeActionFor(failure("transient"), "running", false)).toBeNull();
    expect(resumeActionFor(failure("transient"), "completed", false)).toBeNull();
    expect(resumeActionFor(failure("transient"), "failed", true)).toBeNull();
  });
});
