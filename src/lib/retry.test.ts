import { afterEach, describe, expect, it, vi } from "vitest";
import { withRetry } from "./retry.js";

/** A transient (retryable) error as classifyError sees it. */
function transient(msg = "boom"): Error {
  return Object.assign(new Error(msg), { status: 503 });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("withRetry", () => {
  it("returns the result on first success without retrying", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const result = await withRetry(fn, { retries: 3, delayMs: 1, label: "test" });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries up to the configured count then succeeds", async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(transient("fail1"))
      .mockRejectedValueOnce(transient("fail2"))
      .mockResolvedValueOnce("ok");
    const result = await withRetry(fn, { retries: 3, delayMs: 1, label: "test" });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("stops after retries and rethrows last error", async () => {
    const fn = vi.fn().mockRejectedValue(transient("always fails"));
    await expect(withRetry(fn, { retries: 2, delayMs: 1, label: "test" })).rejects.toThrow("always fails");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("stops immediately when isRetryable returns false", async () => {
    const fn = vi.fn().mockRejectedValue(transient("non-retryable"));
    await expect(
      withRetry(fn, { retries: 5, delayMs: 1, label: "test", isRetryable: () => false }),
    ).rejects.toThrow("non-retryable");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry a permanent error (calls fn once)", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("plain unknown error"));
    await expect(withRetry(fn, { retries: 5, delayMs: 1, label: "test" })).rejects.toThrow("plain unknown error");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("fixed backoff behaviour unchanged for existing callers", async () => {
    vi.useFakeTimers();
    const rnd = vi.spyOn(Math, "random").mockReturnValue(0.01);
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error("a"))
      .mockRejectedValueOnce(new Error("b"))
      .mockResolvedValueOnce("ok");
    const promise = withRetry(fn, { retries: 3, delayMs: 100, backoff: "fixed", label: "test", isRetryable: () => true });
    await vi.advanceTimersByTimeAsync(99);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(await promise).toBe("ok");
    expect(rnd).not.toHaveBeenCalled();
  });

  it("applies exponential backoff delays (jitter off)", async () => {
    vi.useFakeTimers();
    const fn = vi.fn()
      .mockRejectedValueOnce(transient("fail1"))
      .mockRejectedValueOnce(transient("fail2"))
      .mockResolvedValueOnce("ok");
    const promise = withRetry(fn, { retries: 3, delayMs: 100, backoff: "exponential", jitter: false, label: "test" });
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    expect(await promise).toBe("ok");
  });

  it("exponential delay with jitter stays within [0, min(maxDelayMs, delay*2^n)]", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const onRetry = vi.fn();
    const fn = vi.fn()
      .mockRejectedValueOnce(transient("1"))
      .mockRejectedValueOnce(transient("2"))
      .mockRejectedValueOnce(transient("3"))
      .mockResolvedValueOnce("ok");
    const promise = withRetry(fn, {
      retries: 4, delayMs: 100, backoff: "exponential", maxDelayMs: 300, label: "test", onRetry,
    });
    await vi.advanceTimersByTimeAsync(50); // cap 100 * 0.5
    await vi.advanceTimersByTimeAsync(100); // cap 200 * 0.5
    await vi.advanceTimersByTimeAsync(150); // cap min(300,400) * 0.5
    expect(await promise).toBe("ok");
    expect(onRetry.mock.calls.map((c) => c[0].waitMs)).toEqual([50, 100, 150]);
    expect(onRetry.mock.calls[0][0].attempt).toBe(1);
    expect(onRetry.mock.calls[0][0].classified.kind).toBe("transient");
  });

  it("waits retryAfterMs when the error carries it", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const rateLimited = Object.assign(new Error("slow down"), { status: 429, headers: { "retry-after": "5" } });
    const fn = vi.fn().mockRejectedValueOnce(rateLimited).mockResolvedValueOnce("ok");
    const promise = withRetry(fn, { retries: 2, delayMs: 100, backoff: "exponential", label: "test" });
    await vi.advanceTimersByTimeAsync(4999);
    expect(fn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await promise).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("caps retry-after by maxDelayMs", async () => {
    vi.useFakeTimers();
    const rateLimited = Object.assign(new Error("slow"), { status: 429, headers: { "retry-after": "120" } });
    const fn = vi.fn().mockRejectedValueOnce(rateLimited).mockResolvedValueOnce("ok");
    const promise = withRetry(fn, { retries: 2, delayMs: 100, maxDelayMs: 1000, label: "test" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await promise).toBe("ok");
  });
});
