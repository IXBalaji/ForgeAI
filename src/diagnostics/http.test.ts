import { afterEach, describe, expect, it, vi } from "vitest";
import { probe } from "./http.js";

afterEach(() => vi.unstubAllGlobals());

describe("probe body scrubbing", () => {
  it("scrubs a secret that straddles the 200-char boundary before slicing", async () => {
    const secret = "SuperSecretToken-ABCDEFGHIJ";
    const body = "x".repeat(190) + secret + "y".repeat(50);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 401 })));
    const r = await probe("https://x.example", {}, 1000, [secret]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.detail).not.toContain("SuperSec");
    expect(r.detail).not.toContain("ABCDEFGHIJ");
    expect(r.detail.length).toBeLessThan(300);
  });
});
