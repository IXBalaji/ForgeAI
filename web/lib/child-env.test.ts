import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChildEnv, loadChildEnv } from "./child-env";

describe("buildChildEnv", () => {
  it("lets file values override the base and keeps other base values", () => {
    const out = buildChildEnv({ A: "old", B: "keep" }, "A=new\nC=3\n");
    expect(out).toMatchObject({ A: "new", B: "keep", C: "3" });
  });
  it("returns a copy of base when there is no file", () => {
    const base = { A: "1" };
    const out = buildChildEnv(base, null);
    expect(out).toEqual(base);
    expect(out).not.toBe(base);
    expect(buildChildEnv(base, "")).toEqual(base);
  });
  it("does not mutate base", () => {
    const base = { A: "1" };
    buildChildEnv(base, "A=2");
    expect(base.A).toBe("1");
  });
});

describe("loadChildEnv", () => {
  it("reads <root>/.env and tolerates a missing file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "child-env-"));
    try {
      expect(loadChildEnv(root, { A: "1" })).toEqual({ A: "1" });
      fs.writeFileSync(path.join(root, ".env"), "A=2\n");
      expect(loadChildEnv(root, { A: "1" }).A).toBe("2");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
