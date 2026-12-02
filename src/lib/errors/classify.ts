import Anthropic from "@anthropic-ai/sdk";
import { JiraApiError, JiraAuthError } from "../../integrations/tracker/errors.js";
import { GitHubApiError, GitHubAuthError } from "../../integrations/vcs/errors.js";

export type ErrorKind = "transient" | "rate_limited" | "permanent" | "refusal" | "bad_output";

export interface ClassifiedError {
  kind: ErrorKind;
  retryable: boolean;
  retryAfterMs?: number;
  requestId?: string;
  status?: number;
  message: string;
}

/** Thrown when the model output is unusable (e.g. stop_reason max_tokens, empty). Retryable: sampling may differ. */
export class BadOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadOutputError";
  }
}

const NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET"]);

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const h = headers as { get?: (n: string) => string | null | undefined };
  if (typeof h.get === "function") return h.get(name) ?? undefined;
  const rec = headers as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() === name && rec[k] != null) return String(rec[k]);
  }
  return undefined;
}

function parseRetryAfterMs(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function fromStatus(status: number): Pick<ClassifiedError, "kind" | "retryable"> {
  if (status === 429) return { kind: "rate_limited", retryable: true };
  if (status === 408 || status === 409 || status >= 500) return { kind: "transient", retryable: true };
  return { kind: "permanent", retryable: false };
}

export function classifyError(err: unknown): ClassifiedError {
  if (!(err instanceof Error)) {
    return { kind: "permanent", retryable: false, message: String(err) };
  }
  const message = err.message;
  if (err instanceof BadOutputError) return { kind: "bad_output", retryable: true, message };
  if (err instanceof JiraAuthError || err instanceof GitHubAuthError) {
    return { kind: "permanent", retryable: false, status: err.status, message };
  }
  if (err instanceof JiraApiError || err instanceof GitHubApiError) {
    const status = (err as { status?: number }).status;
    if (typeof status === "number") return { ...fromStatus(status), status, message };
  }

  if (err instanceof Anthropic.APIConnectionError) {
    return { kind: "transient", retryable: true, message };
  }

  const e = err as Error & { status?: unknown; headers?: unknown; requestID?: unknown; code?: unknown; cause?: unknown };
  if (typeof e.status === "number") {
    const requestId =
      (typeof e.requestID === "string" ? e.requestID : undefined) ?? readHeader(e.headers, "request-id");
    const out: ClassifiedError = { ...fromStatus(e.status), status: e.status, message };
    if (requestId) out.requestId = requestId;
    if (e.status === 429) {
      const ms = parseRetryAfterMs(readHeader(e.headers, "retry-after"));
      if (ms !== undefined) out.retryAfterMs = ms;
    }
    return out;
  }

  const code = typeof e.code === "string" ? e.code : (e.cause as { code?: unknown } | undefined)?.code;
  if (
    e.name === "AbortError" ||
    e.name === "APIConnectionError" ||
    e.name === "APIConnectionTimeoutError" ||
    (typeof code === "string" && NETWORK_CODES.has(code)) ||
    /fetch failed|ECONNRESET|ETIMEDOUT/.test(message)
  ) {
    return { kind: "transient", retryable: true, message };
  }
  return { kind: "permanent", retryable: false, message };
}
