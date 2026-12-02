import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { BadOutputError } from "../lib/errors/classify.js";

const queryMock = vi.fn();
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: (...a: unknown[]) => queryMock(...a) }));

import { traceAnthropicMessagesCreate, traceAnthropicAgentSdkQuery } from "./anthropic-tracing.js";

const opts = { agent_name: "triage", operation_name: "op", model_name: "m" } as any;

function msg(over: Record<string, unknown> = {}): any {
  return {
    id: "x", model: "m", stop_reason: "end_turn",
    content: [{ type: "text", text: "hello" }],
    usage: { input_tokens: 1, output_tokens: 1 },
    ...over,
  };
}
function apiErr(status: number): Error {
  return Object.assign(new Error(`status ${status}`), { status, headers: {} });
}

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
  queryMock.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("traceAnthropicMessagesCreate", () => {
  it("retries a 529 then succeeds (2 calls)", async () => {
    const call = vi.fn().mockRejectedValueOnce(apiErr(529)).mockResolvedValueOnce(msg());
    const p = traceAnthropicMessagesCreate(opts, {}, call);
    await settle(p);
    await expect(p).resolves.toMatchObject({ id: "x" });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("does not retry 401", async () => {
    const call = vi.fn().mockRejectedValue(apiErr(401));
    const p = traceAnthropicMessagesCreate(opts, {}, call);
    const assertion = expect(p).rejects.toThrow("status 401");
    await settle(p);
    await assertion;
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("max_tokens response -> BadOutputError after retries", async () => {
    const call = vi.fn().mockResolvedValue(msg({ stop_reason: "max_tokens" }));
    const p = traceAnthropicMessagesCreate(opts, {}, call);
    const assertion = expect(p).rejects.toBeInstanceOf(BadOutputError);
    await settle(p);
    await assertion;
    expect(call.mock.calls.length).toBeGreaterThan(1);
  });

  it("empty text content -> BadOutputError", async () => {
    const call = vi.fn().mockResolvedValue(msg({ content: [{ type: "text", text: "  " }] }));
    const p = traceAnthropicMessagesCreate(opts, {}, call);
    const assertion = expect(p).rejects.toBeInstanceOf(BadOutputError);
    await settle(p);
    await assertion;
  });

  it("constructs the client with timeout and maxRetries 0", async () => {
    let seen: Anthropic | undefined;
    const call = vi.fn(async (c: Anthropic) => { seen = c; return msg(); });
    await traceAnthropicMessagesCreate(opts, {}, call);
    expect(seen!.maxRetries).toBe(0);
    expect(seen!.timeout).toBe(120_000);
  });
});

describe("traceAnthropicAgentSdkQuery", () => {
  const base = { agent_name: "developer", operation_name: "op", model_name: "m", inputs: {}, prompt: "p", sdkOptions: {} } as any;
  const okStream = () => (async function* () { yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } }; })();

  it("3 transient failures then success", async () => {
    queryMock
      .mockImplementationOnce(() => { throw apiErr(529); })
      .mockImplementationOnce(() => { throw apiErr(503); })
      .mockImplementationOnce(() => { throw apiErr(500); })
      .mockImplementationOnce(okStream);
    const p = traceAnthropicAgentSdkQuery(base);
    await settle(p);
    await expect(p).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(4);
  });

  it("401 aborts after 1 attempt", async () => {
    queryMock.mockImplementation(() => { throw apiErr(401); });
    const p = traceAnthropicAgentSdkQuery(base);
    const assertion = expect(p).rejects.toThrow("status 401");
    await settle(p);
    await assertion;
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 400])("%i whose message mentions rate limit is NOT retried", async (status) => {
    queryMock.mockImplementation(() => {
      throw Object.assign(new Error("rate limit timeout"), { status, headers: {} });
    });
    const p = traceAnthropicAgentSdkQuery(base);
    const assertion = expect(p).rejects.toThrow("rate limit");
    await settle(p.catch(() => {}));
    await assertion;
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it("status-less plain Error with timeout is still retried", async () => {
    queryMock.mockImplementationOnce(() => { throw new Error("request timeout"); }).mockImplementationOnce(okStream);
    const p = traceAnthropicAgentSdkQuery(base);
    await settle(p);
    await expect(p).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(2);
  });
});

describe("Claude call step tracking", () => {
  it("records a step with model and tokens when a pipeline context exists", async () => {
    const { runWithPipelineContext } = await import("./pipeline-context.js");
    const finish = vi.fn().mockResolvedValue(undefined);
    const startStep = vi.fn().mockResolvedValue({ id: "s1", finish });
    vi.doMock("../orchestrator/step-tracking.js", async (orig) => ({
      ...(await orig<typeof import("../orchestrator/step-tracking.js")>()),
      startStep,
    }));
    const call = vi.fn().mockRejectedValueOnce(apiErr(529)).mockResolvedValueOnce(msg({ usage: { input_tokens: 5, output_tokens: 7 } }));
    const p = runWithPipelineContext({ pipeline_run_id: "cycle-9" }, () => traceAnthropicMessagesCreate(opts, {}, call));
    await settle(p);
    await p;
    vi.doUnmock("../orchestrator/step-tracking.js");

    expect(startStep).toHaveBeenCalledTimes(2);
    expect(startStep.mock.calls[0][0]).toMatchObject({ cycleId: "cycle-9", agent: "triage", node: "op", attempt: 1 });
    expect(startStep.mock.calls[1][0]).toMatchObject({ attempt: 2 });
    expect(finish.mock.calls[0][0]).toMatchObject({ status: "retried" });
    expect(finish.mock.calls[1][0]).toMatchObject({ status: "success", model: "m", inputTokens: 5, outputTokens: 7 });
  });
});
