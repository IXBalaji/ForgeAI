import { beforeEach, describe, expect, it, vi } from "vitest";

const hist = vi.hoisted(() => ({
  listCycles: vi.fn(),
  getCycleHistory: vi.fn(),
}));

vi.mock("@/lib/history", () => ({
  listCycles: (...a: unknown[]) => hist.listCycles(...a),
  getCycleHistory: (...a: unknown[]) => hist.getCycleHistory(...a),
  isValidCycleId: (id: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(id),
}));
vi.mock("next/server", () => ({
  NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ status: init?.status ?? 200, body }) },
}));

import { GET as list } from "./route";
import { GET as detail } from "./[cycleId]/route";

beforeEach(() => {
  hist.listCycles.mockReset();
  hist.getCycleHistory.mockReset();
});

const ctx = (cycleId: string) => ({ params: Promise.resolve({ cycleId }) });

describe("GET /api/history", () => {
  it("returns cycles and clamps the limit", async () => {
    hist.listCycles.mockResolvedValue([{ id: "c1" }]);
    const res = (await list(new Request("http://x/api/history?limit=100000"))) as any;
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cycles: [{ id: "c1" }] });
    expect(hist.listCycles).toHaveBeenCalledWith(200);
  });

  it("uses the default limit for junk input", async () => {
    hist.listCycles.mockResolvedValue([]);
    await list(new Request("http://x/api/history?limit=abc"));
    expect(hist.listCycles).toHaveBeenCalledWith(50);
  });
});

describe("GET /api/history/[cycleId]", () => {
  it("returns 404 for an invalid id without querying", async () => {
    const res = (await detail(new Request("http://x"), ctx("../etc/passwd"))) as any;
    expect(res.status).toBe(404);
    expect(hist.getCycleHistory).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown cycle", async () => {
    hist.getCycleHistory.mockResolvedValue(null);
    const res = (await detail(new Request("http://x"), ctx("nope"))) as any;
    expect(res.status).toBe(404);
  });

  it("returns the history, with errors already sanitized by the lib", async () => {
    hist.getCycleHistory.mockResolvedValue({ cycle: { id: "c1" }, steps: [], tickets: [] });
    const res = (await detail(new Request("http://x"), ctx("c1"))) as any;
    expect(res.status).toBe(200);
    expect(res.body.cycle.id).toBe("c1");
  });

  it("returns a generic 500 that does not leak the error text", async () => {
    hist.getCycleHistory.mockRejectedValue(new Error("password=hunter2 relation does not exist"));
    const res = (await detail(new Request("http://x"), ctx("c1"))) as any;
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("hunter2");
  });
});
