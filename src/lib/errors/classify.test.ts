import { describe, it, expect } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { classifyError, BadOutputError } from "./classify.js";
import { JiraAuthError, JiraApiError } from "../../integrations/tracker/errors.js";
import { GitHubAuthError, GitHubApiError } from "../../integrations/vcs/errors.js";

const anth = (status: number, headers: Record<string, string> = {}, type = "api_error") =>
  Anthropic.APIError.generate(status, { type: "error", error: { type, message: "boom" } }, "boom", new Headers(headers));

describe("classifyError", () => {
  it("429 with retry-after: 7 header -> rate_limited, retryable, retryAfterMs 7000", () => {
    const c = classifyError(anth(429, { "retry-after": "7" }, "rate_limit_error"));
    expect(c).toMatchObject({ kind: "rate_limited", retryable: true, retryAfterMs: 7000, status: 429 });
  });
  it.each([529, 500, 502, 503])("%i -> transient, retryable", (s) => {
    expect(classifyError(anth(s))).toMatchObject({ kind: "transient", retryable: true, status: s });
  });
  it("401/403 Anthropic -> permanent", () => {
    for (const s of [401, 403]) expect(classifyError(anth(s))).toMatchObject({ kind: "permanent", retryable: false });
  });
  it("JiraAuthError and GitHubAuthError -> permanent", () => {
    expect(classifyError(new JiraAuthError(401, "/x"))).toMatchObject({ kind: "permanent", retryable: false, status: 401 });
    expect(classifyError(new GitHubAuthError(403, "/x"))).toMatchObject({ kind: "permanent", retryable: false, status: 403 });
  });
  it("JiraApiError uses structured status", () => {
    expect(classifyError(new JiraApiError(503, "GET", "/x", "b"))).toMatchObject({ kind: "transient", retryable: true, status: 503 });
    expect(classifyError(new JiraApiError(429, "GET", "/x", "b"))).toMatchObject({ kind: "rate_limited", retryable: true });
    expect(classifyError(new JiraApiError(400, "GET", "/x", "b"))).toMatchObject({ kind: "permanent", retryable: false });
  });
  it("400 -> permanent", () => {
    expect(classifyError(anth(400))).toMatchObject({ kind: "permanent", retryable: false });
  });
  it("network errors -> transient", () => {
    const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const timeout = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchFailed = new TypeError("fetch failed");
    for (const e of [reset, timeout, abort, fetchFailed]) {
      expect(classifyError(e)).toMatchObject({ kind: "transient", retryable: true });
    }
  });
  it("Anthropic SDK connection and timeout errors -> transient", () => {
    expect(classifyError(new Anthropic.APIConnectionTimeoutError())).toMatchObject({ kind: "transient", retryable: true });
    expect(classifyError(new Anthropic.APIConnectionError({ message: "x" }))).toMatchObject({ kind: "transient", retryable: true });
  });
  it("GitHubApiError uses structured status", () => {
    expect(classifyError(new GitHubApiError(502, "GET", "/x", "b"))).toMatchObject({ kind: "transient", retryable: true, status: 502 });
    expect(classifyError(new GitHubApiError(429, "GET", "/x", "b"))).toMatchObject({ kind: "rate_limited", retryable: true });
    expect(classifyError(new GitHubApiError(404, "GET", "/x", "b"))).toMatchObject({ kind: "permanent", retryable: false });
  });
  it("BadOutputError -> bad_output", () => {
    expect(classifyError(new BadOutputError("stop_reason max_tokens"))).toMatchObject({ kind: "bad_output", retryable: true });
  });
  it("request-id header -> requestId", () => {
    expect(classifyError(anth(500, { "request-id": "req_abc" })).requestId).toBe("req_abc");
  });
  it("unknown Error -> permanent", () => {
    expect(classifyError(new Error("weird"))).toMatchObject({ kind: "permanent", retryable: false, message: "weird" });
    expect(classifyError("str")).toMatchObject({ kind: "permanent", retryable: false });
  });
});
