import { afterEach, describe, expect, it, vi } from "vitest";
import { checkLangsmith, checkSlack, checkSmtp } from "./checks-optional.js";

const smtpEnv = { SMTP_HOST: "smtp.x.com", SMTP_USER: "u", SMTP_PASS: "pw-secret", SMTP_PORT: "587" } as NodeJS.ProcessEnv;

function fakeTransport(verify: () => Promise<unknown>) {
  const create = vi.fn((_opts: unknown) => ({ verify }));
  return create as unknown as Parameters<typeof checkSmtp>[1] & typeof create;
}
function stub(fn: (url: string, init: RequestInit) => Promise<Response>) {
  const m = vi.fn(fn);
  vi.stubGlobal("fetch", m);
  return m;
}
afterEach(() => vi.unstubAllGlobals());

describe("checkSmtp", () => {
  it("not_configured when unset, no transport created", async () => {
    const create = fakeTransport(async () => true);
    const r = await checkSmtp({} as NodeJS.ProcessEnv, create);
    expect(r.status).toBe("not_configured");
    expect(r.severity).toBe("optional");
    expect(create).not.toHaveBeenCalled();
  });
  it("ok when verify resolves; timeout 10000; secure false on 587", async () => {
    const create = fakeTransport(async () => true);
    const r = await checkSmtp(smtpEnv, create);
    expect(r.status).toBe("ok");
    expect(create.mock.calls[0][0]).toMatchObject({ host: "smtp.x.com", port: 587, secure: false, connectionTimeout: 10000 });
  });
  it("secure true on 465", async () => {
    const create = fakeTransport(async () => true);
    await checkSmtp({ ...smtpEnv, SMTP_PORT: "465" } as NodeJS.ProcessEnv, create);
    expect(create.mock.calls[0][0]).toMatchObject({ port: 465, secure: true });
  });
  it("EAUTH -> auth, no secret leak", async () => {
    const create = fakeTransport(async () => {
      throw Object.assign(new Error("Invalid login pw-secret"), { code: "EAUTH" });
    });
    const r = await checkSmtp(smtpEnv, create);
    expect(r.status).toBe("failed");
    expect(r.failureKind).toBe("auth");
    expect(r.message).not.toContain("pw-secret");
  });
  it("ECONNECTION / ETIMEDOUT -> unreachable", async () => {
    for (const code of ["ECONNECTION", "ETIMEDOUT"]) {
      const create = fakeTransport(async () => {
        throw Object.assign(new Error("boom"), { code });
      });
      const r = await checkSmtp(smtpEnv, create);
      expect(r.failureKind).toBe("unreachable");
    }
  });
});

describe("checkLangsmith", () => {
  const base = { LANGSMITH_API_KEY: "ls-secret", LANGSMITH_TRACING_V2: "true" } as NodeJS.ProcessEnv;
  it("key unset -> not_configured", async () => {
    expect((await checkLangsmith({} as NodeJS.ProcessEnv)).status).toBe("not_configured");
  });
  it("tracing off -> not_configured 'tracing disabled'", async () => {
    const m = stub(async () => new Response("", { status: 200 }));
    const r = await checkLangsmith({ LANGSMITH_API_KEY: "k" } as NodeJS.ProcessEnv);
    expect(r.status).toBe("not_configured");
    expect(r.message).toContain("tracing disabled");
    expect(m).not.toHaveBeenCalled();
  });
  it("200 -> ok with x-api-key and default endpoint", async () => {
    const m = stub(async () => new Response("{}", { status: 200 }));
    const r = await checkLangsmith(base);
    expect(r.status).toBe("ok");
    expect(m.mock.calls[0][0]).toBe("https://api.smith.langchain.com/api/v1/sessions?limit=1");
    expect((m.mock.calls[0][1].headers as Record<string, string>)["x-api-key"]).toBe("ls-secret");
  });
  it("honors legacy LANGCHAIN_TRACING_V2 / LANGCHAIN_API_KEY; LANGSMITH_* wins", async () => {
    const m = stub(async () => new Response("{}", { status: 200 }));
    const r = await checkLangsmith({ LANGCHAIN_API_KEY: "lc-key", LANGCHAIN_TRACING_V2: "true" } as NodeJS.ProcessEnv);
    expect(r.status).toBe("ok");
    expect((m.mock.calls[0][1].headers as Record<string, string>)["x-api-key"]).toBe("lc-key");
    const off = await checkLangsmith({
      LANGSMITH_API_KEY: "k",
      LANGSMITH_TRACING_V2: "false",
      LANGCHAIN_TRACING_V2: "true",
    } as NodeJS.ProcessEnv);
    expect(off.status).toBe("not_configured");
  });
  it("endpoint variants are not doubled", async () => {
    for (const ep of ["https://eu.api.x.com/", "https://eu.api.x.com/api/v1", "https://eu.api.x.com/api/v1/"]) {
      const m = stub(async () => new Response("{}", { status: 200 }));
      await checkLangsmith({ ...base, LANGSMITH_ENDPOINT: ep } as NodeJS.ProcessEnv);
      expect(m.mock.calls[0][0]).toBe("https://eu.api.x.com/api/v1/sessions?limit=1");
    }
  });
  it("403 -> auth; 404 mentions LANGSMITH_ENDPOINT", async () => {
    stub(async () => new Response("no", { status: 403 }));
    const r = await checkLangsmith(base);
    expect(r.failureKind).toBe("auth");
    stub(async () => new Response("no", { status: 404 }));
    const r2 = await checkLangsmith(base);
    expect(r2.failureKind).toBe("auth");
    expect(r2.message).toContain("LANGSMITH_ENDPOINT");
  });
  it("500 -> unreachable", async () => {
    stub(async () => new Response("", { status: 500 }));
    expect((await checkLangsmith(base, { timeoutMs: 50 })).failureKind).toBe("unreachable");
  });
});

describe("checkSlack", () => {
  it("unset -> not_configured", async () => {
    expect((await checkSlack({} as NodeJS.ProcessEnv)).status).toBe("not_configured");
  });
  it("valid webhook -> ok, no fetch, URL not in message", async () => {
    const m = stub(async () => new Response("", { status: 200 }));
    const url = "https://hooks.slack.com/services/T/B/x";
    const r = await checkSlack({ SLACK_WEBHOOK_URL: url } as NodeJS.ProcessEnv);
    expect(r.status).toBe("ok");
    expect(m).not.toHaveBeenCalled();
    expect(r.message).not.toContain(url);
  });
  it("invalid -> failed auth, URL not echoed", async () => {
    for (const bad of ["http://evil", "not a url"]) {
      const r = await checkSlack({ SLACK_WEBHOOK_URL: bad } as NodeJS.ProcessEnv);
      expect(r.status).toBe("failed");
      expect(r.failureKind).toBe("auth");
      expect(r.message).toContain("not a Slack webhook URL");
      expect(r.message).not.toContain(bad);
    }
  });
});
