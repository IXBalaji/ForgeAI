import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";

export type EnvMap = Record<string, string | undefined>;

/**
 * Merge freshly parsed .env contents over a base environment. File values win,
 * so a credential rotated in .env after the web server started is used by the
 * pipeline child (the server's own process.env is a stale snapshot). Values are
 * never logged.
 */
export function buildChildEnv(
  base: EnvMap,
  envFileContents: string | null | undefined,
): EnvMap {
  if (!envFileContents) return { ...base };
  let parsed: Record<string, string>;
  try {
    parsed = parse(envFileContents);
  } catch {
    return { ...base };
  }
  return { ...base, ...parsed };
}

/** Read `<repoRoot>/.env` (tolerating a missing/unreadable file) and merge it over `base`. */
export function loadChildEnv(repoRoot: string, base: EnvMap = process.env): EnvMap {
  let contents: string | null = null;
  try {
    contents = readFileSync(join(repoRoot, ".env"), "utf8");
  } catch {
    /* missing or unreadable: use the base environment */
  }
  return buildChildEnv(base, contents);
}
