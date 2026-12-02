import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const warn = vi.fn();
vi.mock("../lib/logger.js", () => ({
  logger: { warn: (...a: unknown[]) => warn(...a), info: vi.fn(), error: vi.fn() },
}));

import { classifyIssues } from "./issue-classifier.js";

const issue: any = {
  ruleId: "image-alt", impact: "critical", description: "d", help: "h", helpUrl: "u",
  wcagTags: [], affectedPages: [], totalNodeCount: 1,
};

const errResponse = (status: number) =>
  new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "x" } }), {
    status,
    headers: { "content-type": "application/json", "request-id": "req_1" },
  });
const okResponse = (type: string) =>
  new Response(
    JSON.stringify({
      id: "m", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: JSON.stringify([{ issueType: type, reason: "r", priority: "P2", labels: [] }]) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const fetchMock = vi.fn();
/** Drive fake timers until the promise settles (dynamic imports need real ticks). */
async function settle<T>(p: Promise<T>): Promise<void> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  const deadline = Date.now() + 4000;
  while (!done && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(70_000);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  process.env.ANTHROPIC_API_KEY = "test";
  fetchMock.mockReset();
  warn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("classifyIssues", () => {
  it("529 x4 -> heuristic fallback and fallback flag logged", async () => {
    fetchMock.mockImplementation(async () => errResponse(529));
    const p = classifyIssues([issue]);
    await settle(p);
    const out = await p;
    expect(out[0].issueType).toBe("bad_data"); // heuristic for image-alt
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const call = warn.mock.calls.find((c) => String(c[1]).includes("classifier.fallback_used"));
    expect(call).toBeTruthy();
    expect(String(call![1])).toContain("transient");
  });

  it("success on 2nd try -> LLM result used", async () => {
    fetchMock.mockResolvedValueOnce(errResponse(529)).mockResolvedValueOnce(okResponse("design"));
    const p = classifyIssues([issue]);
    await settle(p);
    const out = await p;
    expect(out[0].issueType).toBe("design");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  const badJson = () =>
    new Response(
      JSON.stringify({
        id: "m", type: "message", role: "assistant", model: "m", stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: "SECRET-MODEL-OUTPUT not json" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  it("parse failure then success on retry -> LLM result used", async () => {
    fetchMock.mockResolvedValueOnce(badJson()).mockResolvedValueOnce(okResponse("design"));
    const p = classifyIssues([issue]);
    await settle(p);
    const out = await p;
    expect(out[0].issueType).toBe("design");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("parse failure twice -> fallback flag logged without response content", async () => {
    fetchMock.mockImplementation(async () => badJson());
    const p = classifyIssues([issue]);
    await settle(p);
    const out = await p;
    expect(out[0].issueType).toBe("bad_data");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const msg = warn.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(msg).toContain("classifier.fallback_used");
    expect(msg).toContain("kind=bad_output");
    expect(msg).toContain("model=");
    expect(msg).toContain("attempts=2");
    expect(msg).not.toContain("SECRET-MODEL-OUTPUT");
  });
});
