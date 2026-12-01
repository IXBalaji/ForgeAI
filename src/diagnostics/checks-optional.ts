import { createTransport } from "nodemailer";
import { run, type CheckOpts } from "./checks-critical.js";
import { cleanEnv, probe } from "./http.js";
import type { CheckResult } from "./types.js";

type CreateTransport = (options: Record<string, unknown>) => { verify(): Promise<unknown> };

const SMTP_AUTH_CODES = new Set(["EAUTH"]);

export function checkSmtp(
  env: NodeJS.ProcessEnv = process.env,
  createTransportImpl: CreateTransport = createTransport as unknown as CreateTransport,
  opts?: CheckOpts,
): Promise<CheckResult> {
  const host = cleanEnv(env.SMTP_HOST);
  const user = cleanEnv(env.SMTP_USER);
  const pass = cleanEnv(env.SMTP_PASS);
  return run(
    "smtp",
    "SMTP",
    [pass],
    async () => {
      const miss = [
        ["SMTP_HOST", host],
        ["SMTP_USER", user],
        ["SMTP_PASS", pass],
      ]
        .filter(([, v]) => !v)
        .map(([k]) => k);
      if (miss.length) {
        return {
          status: "not_configured",
          message: `SMTP not configured (missing ${miss.join(", ")}). Email notifications are skipped.`,
        };
      }
      const port = Number(cleanEnv(env.SMTP_PORT)) || 587;
      const timeout = opts?.timeoutMs ?? 10_000;
      const transport = createTransportImpl({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
        connectionTimeout: timeout,
        greetingTimeout: timeout,
        socketTimeout: timeout,
      });
      try {
        await transport.verify();
        return { status: "ok", message: `SMTP server ${host}:${port} accepted the credentials.` };
      } catch (err) {
        const e = err as { code?: string; message?: string };
        if (e.code && SMTP_AUTH_CODES.has(e.code)) {
          return {
            status: "failed",
            failureKind: "auth",
            message: `SMTP rejected the credentials (${e.message ?? e.code}). Check SMTP_USER and SMTP_PASS.`,
          };
        }
        return {
          status: "failed",
          failureKind: "unreachable",
          message: `SMTP server ${host}:${port} is unreachable (${e.code ?? e.message ?? "unknown error"}). Check SMTP_HOST and SMTP_PORT.`,
        };
      }
    },
    "optional",
  );
}

export function langsmithSessionsUrl(endpoint: string): string {
  let base = (endpoint || "https://api.smith.langchain.com").replace(/\/+$/, "");
  if (base.endsWith("/api/v1")) base = base.slice(0, -"/api/v1".length);
  return `${base}/api/v1/sessions?limit=1`;
}

export function checkLangsmith(
  env: NodeJS.ProcessEnv = process.env,
  opts?: CheckOpts,
): Promise<CheckResult> {
  // Same precedence as src/integrations/observability.ts: LANGSMITH_* wins over legacy LANGCHAIN_*.
  const key = cleanEnv(env.LANGSMITH_API_KEY ?? env.LANGCHAIN_API_KEY);
  const tracing = cleanEnv(env.LANGSMITH_TRACING_V2 ?? env.LANGCHAIN_TRACING_V2).toLowerCase() === "true";
  const endpoint = cleanEnv(env.LANGSMITH_ENDPOINT);
  return run(
    "langsmith",
    "LangSmith",
    [key],
    async () => {
      if (!key) {
        return { status: "not_configured", message: "LANGSMITH_API_KEY is not set; LangSmith tracing is off." };
      }
      if (!tracing) {
        return { status: "not_configured", message: "LangSmith tracing disabled (LANGSMITH_TRACING_V2 is not \"true\")." };
      }
      const r = await probe(
        langsmithSessionsUrl(endpoint),
        { method: "GET", headers: { "x-api-key": key, Accept: "application/json" } },
        opts?.timeoutMs,
        [key],
      );
      if (r.ok) return { status: "ok", message: "LangSmith API key accepted." };
      if (r.kind === "auth") {
        return {
          status: "failed",
          failureKind: "auth",
          message: `LangSmith rejected the request (${r.detail}). Check LANGSMITH_ENDPOINT and LANGSMITH_API_KEY.`,
        };
      }
      return {
        status: "failed",
        failureKind: "unreachable",
        message: `LangSmith is unreachable (${r.detail}). Check LANGSMITH_ENDPOINT and network access.`,
      };
    },
    "optional",
  );
}

export function checkSlack(env: NodeJS.ProcessEnv = process.env): Promise<CheckResult> {
  const url = cleanEnv(env.SLACK_WEBHOOK_URL);
  return run(
    "slack",
    "Slack",
    [url],
    async () => {
      if (!url) {
        return { status: "not_configured", message: "SLACK_WEBHOOK_URL is not set; Slack notifications are skipped." };
      }
      let valid = false;
      try {
        const u = new URL(url);
        valid = u.protocol === "https:" && u.hostname === "hooks.slack.com";
      } catch {
        valid = false;
      }
      if (!valid) {
        return {
          status: "failed",
          failureKind: "auth",
          message: "SLACK_WEBHOOK_URL is not a Slack webhook URL (expected https://hooks.slack.com/services/...).",
        };
      }
      return { status: "ok", message: "Slack webhook URL format is valid (no message sent)." };
    },
    "optional",
  );
}
