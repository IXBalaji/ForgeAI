import { redactSecrets } from "../observability/sanitize.js";

export type ProbeResult =
  | { ok: true }
  | { ok: false; kind: "auth" | "unreachable"; detail: string };

/** Trim and strip one pair of surrounding quotes. */
export function cleanEnv(value: string | undefined): string {
  let v = (value ?? "").trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

/** Remove literal secret values, then apply pattern-based redaction. */
export function scrub(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length > 0) out = out.split(s).join("[redacted]");
  }
  return redactSecrets(out);
}

async function attempt(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  secrets: (string | undefined)[],
): Promise<ProbeResult> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return { ok: true };
    let body = "";
    try {
      // Scrub the FULL body first: slicing first could cut a secret in half and leak its prefix.
      body = scrub(await res.text(), secrets).slice(0, 200);
    } catch {
      /* ignore */
    }
    const detail = scrub(`HTTP ${res.status}${body ? ` ${body}` : ""}`, secrets);
    if (res.status >= 500 || res.status === 429) return { ok: false, kind: "unreachable", detail };
    // 401/403 and other 4xx (e.g. 404 on a repo) are access problems.
    return { ok: false, kind: "auth", detail };
  } catch (err) {
    const name = (err as { name?: string })?.name;
    const msg =
      name === "TimeoutError" || name === "AbortError"
        ? `timed out after ${timeoutMs}ms`
        : ((err as Error)?.message ?? String(err));
    return { ok: false, kind: "unreachable", detail: scrub(msg, secrets) };
  }
}

export async function probe(
  url: string,
  init: RequestInit,
  timeoutMs = 10_000,
  secrets: (string | undefined)[] = [],
): Promise<ProbeResult> {
  const first = await attempt(url, init, timeoutMs, secrets);
  if (!first.ok && first.kind === "unreachable") return attempt(url, init, timeoutMs, secrets);
  return first;
}
