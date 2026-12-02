import { beforeEach, describe, expect, it, vi } from "vitest";

const logError = vi.fn();
vi.mock("../lib/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => logError(...a) } }));
vi.mock("pg", async () => (await import("../test-support/fake-pg.js")).fakePgModule);

beforeEach(() => {
  vi.clearAllMocks();
});

// First import pulls in failure-category's dependency tree, which is slow under a loaded parallel run.
describe("handleCommandFailure (CLI orchestrate / resume exit path)", { timeout: 30_000 }, () => {
  it("a blocked run exits non-zero with the busy message and a busy sentinel", async () => {
    const { handleCommandFailure } = await import("./command-failure.js");
    const { RunLockError } = await import("../lib/run-lock.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const code = handleCommandFailure(new RunLockError());

    expect(code).not.toBe(0);
    expect(logError).toHaveBeenCalledWith("cli", "Another cycle is running — only one cycle can run at a time.");
    expect(log).toHaveBeenCalledWith("CYCLE_FAILED: busy | Another cycle is running — only one cycle can run at a time.");
    log.mockRestore();
  });

  it("an incomplete cycle blocked by a permanent failure exits non-zero with just the fix/--force/--fresh message", async () => {
    const { handleCommandFailure } = await import("./command-failure.js");
    const err = Object.assign(new Error("Cannot continue incomplete cycle c1: ... re-run with --force ... Or run with --fresh ..."), {
      name: "IncompleteCycleBlockedError",
    });
    expect(handleCommandFailure(err)).toBe(1);
    expect(logError).toHaveBeenCalledWith("cli", err.message);
    expect(logError).not.toHaveBeenCalledWith("cli", "Command failed", err);
  });

  it("any other failure exits 1 and logs the error", async () => {
    const { handleCommandFailure } = await import("./command-failure.js");
    const err = new Error("boom");
    expect(handleCommandFailure(err)).toBe(1);
    expect(logError).toHaveBeenCalledWith("cli", "Command failed", err);
  });
});
