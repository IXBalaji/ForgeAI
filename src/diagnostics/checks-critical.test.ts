import { afterEach, describe, expect, it, vi } from "vitest";
import { checkAnthropic, checkGithub, checkJira } from "./checks-critical.js";

const jiraEnv = {
  JIRA_BASE_URL: "https://x.atlassian.net",
  JIRA_EMAIL: "me@x.com",
  JIRA_API_TOKEN: "ATATT-secret",
} as NodeJS.ProcessEnv;
const ghEnv = { GITHUB_TOKEN: "ghp_secret", GITHUB_OWNER: "own", GITHUB_REPO: "rep" } as NodeJS.ProcessEnv;
const anEnv = { ANTHROPIC_API_KEY: "sk-ant-secret" } as NodeJS.ProcessEnv;

function res(status: number, body = "") {
  return new Response(body, { status });
}
function stub(fn: (url: string, init: RequestInit) => Promise<Response>) {
  const m = vi.fn(fn);
  vi.stubGlobal("fetch", m);
  return m;
}

afterEach(() => vi.unstubAllGlobals());

function expectMeta(r: { durationMs: number; ranAt: string; severity: string }) {
  expect(r.durationMs).toBeGreaterThanOrEqual(0);
  expect(new Date(r.ranAt).toISOString()).toBe(r.ranAt);
  expect(r.severity).toBe("critical");
}

describe("checkJira", () => {
  it("ok", async () => {
    const f = stub(async () => res(200));
    const r = await checkJira(jiraEnv);
    expect(r.status).toBe("ok");
    expect(r.id).toBe("jira");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://x.atlassian.net/rest/api/3/myself");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Basic " + Buffer.from("me@x.com:ATATT-secret").toString("base64"),
    );
    expectMeta(r);
  });
  it("trailing slash and quoted values", async () => {
    const f = stub(async () => res(200));
    await checkJira({ ...jiraEnv, JIRA_BASE_URL: '"https://x.atlassian.net/"' });
    expect(f.mock.calls[0][0]).toBe("https://x.atlassian.net/rest/api/3/myself");
  });
  it("401 is auth, no retry", async () => {
    const f = stub(async () => res(401));
    const r = await checkJira(jiraEnv);
    expect(r.status).toBe("failed");
    expect(r.failureKind).toBe("auth");
    expect(r.message).toContain("JIRA_API_TOKEN");
    expect(f).toHaveBeenCalledTimes(1);
    expectMeta(r);
  });
  it("503 retries once then unreachable", async () => {
    const f = stub(async () => res(503));
    const r = await checkJira(jiraEnv);
    expect(r.failureKind).toBe("unreachable");
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("missing vars", async () => {
    const f = stub(async () => res(200));
    const r = await checkJira({ JIRA_BASE_URL: "https://x" } as NodeJS.ProcessEnv);
    expect(r.status).toBe("failed");
    expect(r.failureKind).toBe("missing");
    expect(r.message).toContain("JIRA_EMAIL");
    expect(r.message).toContain("JIRA_API_TOKEN");
    expect(f).not.toHaveBeenCalled();
  });
  it("hang resolves unreachable", async () => {
    stub(
      (_u, init) =>
        new Promise((_res, rej) => {
          init.signal!.addEventListener("abort", () =>
            rej(new DOMException("timed out", "TimeoutError")),
          );
        }),
    );
    const r = await checkJira(jiraEnv, { timeoutMs: 50 });
    expect(r.status).toBe("failed");
    expect(r.failureKind).toBe("unreachable");
  });
  it("does not leak the token", async () => {
    stub(async () => res(401, "bad token ATATT-secret"));
    const r = await checkJira(jiraEnv);
    expect(JSON.stringify(r)).not.toContain("ATATT-secret");
  });
});

describe("checkGithub", () => {
  it("ok", async () => {
    const f = stub(async () => res(200));
    const r = await checkGithub(ghEnv);
    expect(r.status).toBe("ok");
    expect(f.mock.calls[0][0]).toBe("https://api.github.com/user");
    expect(f.mock.calls[1][0]).toBe("https://api.github.com/repos/own/rep");
    expectMeta(r);
  });
  it("user 401 is auth", async () => {
    stub(async () => res(401));
    const r = await checkGithub(ghEnv);
    expect(r.failureKind).toBe("auth");
  });
  it("repo 404 is auth with repo message", async () => {
    stub(async (u) => (u.endsWith("/user") ? res(200) : res(404)));
    const r = await checkGithub(ghEnv);
    expect(r.status).toBe("failed");
    expect(r.failureKind).toBe("auth");
    expect(r.message).toContain("own/rep");
  });
  it("missing vars", async () => {
    const r = await checkGithub({} as NodeJS.ProcessEnv);
    expect(r.failureKind).toBe("missing");
  });
  it("does not leak the token", async () => {
    stub(async () => res(401, "bad ghp_secret"));
    const r = await checkGithub(ghEnv);
    expect(JSON.stringify(r)).not.toContain("ghp_secret");
  });
});

describe("checkAnthropic", () => {
  it("ok with headers", async () => {
    const f = stub(async () => res(200));
    const r = await checkAnthropic(anEnv);
    expect(r.status).toBe("ok");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/models?limit=1");
    const h = init.headers as Record<string, string>;
    expect(h["x-api-key"]).toBe("sk-ant-secret");
    expect(h["anthropic-version"]).toBe("2023-06-01");
    expectMeta(r);
  });
  it("401 is auth", async () => {
    stub(async () => res(401, "invalid sk-ant-secret"));
    const r = await checkAnthropic(anEnv);
    expect(r.failureKind).toBe("auth");
    expect(JSON.stringify(r)).not.toContain("sk-ant-secret");
  });
  it("missing key", async () => {
    const r = await checkAnthropic({} as NodeJS.ProcessEnv);
    expect(r.failureKind).toBe("missing");
  });
});
