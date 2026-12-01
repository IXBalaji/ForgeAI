import { cleanEnv, probe, scrub } from "./http.js";
import type { CheckId, CheckResult, CheckStatus, FailureKind, Severity } from "./types.js";

export interface CheckOpts {
  timeoutMs?: number;
}

export type Outcome = { status: CheckStatus; failureKind?: FailureKind; message: string };

export async function run(
  id: CheckId,
  label: string,
  secrets: (string | undefined)[],
  body: () => Promise<Outcome>,
  severity: Severity = "critical",
): Promise<CheckResult> {
  const start = Date.now();
  const ranAt = new Date().toISOString();
  let o: Outcome;
  try {
    o = await body();
  } catch (err) {
    o = {
      status: "failed",
      failureKind: "unreachable",
      message: `${label} check errored: ${(err as Error).message}`,
    };
  }
  return {
    id,
    label,
    severity,
    status: o.status,
    ...(o.failureKind ? { failureKind: o.failureKind } : {}),
    message: scrub(o.message, secrets),
    durationMs: Math.max(0, Date.now() - start),
    ranAt,
  };
}

const missing = (names: string[]): Outcome => ({
  status: "failed",
  failureKind: "missing",
  message: `Missing environment variable(s): ${names.join(", ")}. Set them in .env.`,
});

function missingNames(pairs: [string, string][]): string[] {
  return pairs.filter(([, v]) => !v).map(([k]) => k);
}

export function checkJira(
  env: NodeJS.ProcessEnv = process.env,
  opts?: CheckOpts,
): Promise<CheckResult> {
  const base = cleanEnv(env.JIRA_BASE_URL).replace(/\/+$/, "");
  const email = cleanEnv(env.JIRA_EMAIL);
  const token = cleanEnv(env.JIRA_API_TOKEN);
  return run("jira", "Jira", [token], async () => {
    const miss = missingNames([
      ["JIRA_BASE_URL", base],
      ["JIRA_EMAIL", email],
      ["JIRA_API_TOKEN", token],
    ]);
    if (miss.length) return missing(miss);
    const r = await probe(
      `${base}/rest/api/3/myself`,
      {
        method: "GET",
        headers: {
          Authorization: "Basic " + Buffer.from(`${email}:${token}`).toString("base64"),
          Accept: "application/json",
        },
      },
      opts?.timeoutMs,
      [token, Buffer.from(`${email}:${token}`).toString("base64")],
    );
    if (r.ok) return { status: "ok", message: "Jira credentials accepted." };
    if (r.kind === "auth") {
      return {
        status: "failed",
        failureKind: "auth",
        message: `Jira rejected the credentials (${r.detail}). Check JIRA_EMAIL matches the token owner and that JIRA_API_TOKEN is valid.`,
      };
    }
    return {
      status: "failed",
      failureKind: "unreachable",
      message: `Jira is unreachable at ${base} (${r.detail}). Check JIRA_BASE_URL and network access.`,
    };
  });
}

export function checkGithub(
  env: NodeJS.ProcessEnv = process.env,
  opts?: CheckOpts,
): Promise<CheckResult> {
  const token = cleanEnv(env.GITHUB_TOKEN);
  const owner = cleanEnv(env.GITHUB_OWNER);
  const repo = cleanEnv(env.GITHUB_REPO);
  return run("github", "GitHub", [token], async () => {
    const miss = missingNames([
      ["GITHUB_TOKEN", token],
      ["GITHUB_OWNER", owner],
      ["GITHUB_REPO", repo],
    ]);
    if (miss.length) return missing(miss);
    const init: RequestInit = {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "forgeai-diagnostics",
      },
    };
    const u = await probe("https://api.github.com/user", init, opts?.timeoutMs, [token]);
    if (!u.ok) {
      return u.kind === "auth"
        ? {
            status: "failed",
            failureKind: "auth",
            message: `GitHub rejected GITHUB_TOKEN (${u.detail}). Check the token is valid and not expired.`,
          }
        : {
            status: "failed",
            failureKind: "unreachable",
            message: `GitHub is unreachable (${u.detail}).`,
          };
    }
    const r = await probe(`https://api.github.com/repos/${owner}/${repo}`, init, opts?.timeoutMs, [token]);
    if (r.ok) return { status: "ok", message: `GitHub token can access ${owner}/${repo}.` };
    return r.kind === "auth"
      ? {
          status: "failed",
          failureKind: "auth",
          message: `GITHUB_TOKEN cannot access ${owner}/${repo} (${r.detail}). Check GITHUB_OWNER/GITHUB_REPO and the token's repository permissions.`,
        }
      : {
          status: "failed",
          failureKind: "unreachable",
          message: `GitHub is unreachable (${r.detail}).`,
        };
  });
}

export function checkAnthropic(
  env: NodeJS.ProcessEnv = process.env,
  opts?: CheckOpts,
): Promise<CheckResult> {
  const key = cleanEnv(env.ANTHROPIC_API_KEY);
  return run("anthropic", "Anthropic", [key], async () => {
    if (!key) return missing(["ANTHROPIC_API_KEY"]);
    const r = await probe(
      "https://api.anthropic.com/v1/models?limit=1",
      { method: "GET", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } },
      opts?.timeoutMs,
      [key],
    );
    if (r.ok) return { status: "ok", message: "Anthropic API key accepted." };
    return r.kind === "auth"
      ? {
          status: "failed",
          failureKind: "auth",
          message: `Anthropic rejected ANTHROPIC_API_KEY (${r.detail}). Check the key is valid and has credit.`,
        }
      : {
          status: "failed",
          failureKind: "unreachable",
          message: `Anthropic API is unreachable (${r.detail}).`,
        };
  });
}
