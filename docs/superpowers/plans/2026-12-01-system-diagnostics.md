# System Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A system diagnostic that makes a real call to each external service, blocks the pipeline when a critical credential (Jira, GitHub, Anthropic) is broken, shows optional-service problems (SMTP, LangSmith, Slack) as a banner on every page, and emails the Settings recipients when a critical check fails.

**Architecture:** A standalone diagnostics module in `src/diagnostics/` does all checks, cache writes and alerting in one CLI process (`src/diagnostics/cli.ts`). The web app never imports it; it spawns that CLI and reads the cached JSON result. The main CLI and `POST /api/workflow/start` both gate on a fresh critical-only run.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes in `src/`), Node `fetch`, nodemailer, commander, vitest (root `vitest.config.ts`, covers `src/**/*.test.ts` and `web/lib/**/*.test.ts`), Next.js 15 / React 19 in `web/`.

**Spec:** `docs/superpowers/specs/2026-12-01-system-diagnostics-design.md`

## Global Constraints

- No database changes: no schema, migration, or SQL. Results live in JSON files under `logger/diagnostics/` (already git-ignored). Override the directory with env `DIAGNOSTICS_DIR` (used by tests).
- Critical = `jira`, `github`, `anthropic`. Optional = `smtp`, `langsmith`, `slack`. A critical service with unset variables is `failed` with kind `missing`; an optional one is `not_configured`.
- Failure kinds: 401/403 = `auth`; timeout, network error, 5xx, 429 = `unreachable`; unset = `missing`. Each probe has a 10 s timeout and retries once on `unreachable` only.
- Secrets never appear in results, logs, API responses, UI or emails: every `message` goes through `redactSecrets` (`src/observability/sanitize.ts`), and also has the literal credential values stripped.
- Alert email only on critical failure, only to `EMAIL_TO`/`EMAIL_CC`/`EMAIL_BCC` (no new recipient list). Dedupe: same signature within 24 h is not re-sent; a healthy run clears the signature. Subject prefix `[ALERT]` comes from the existing `sendErrorAlertEmail`.
- Fallback when email cannot be sent: Slack, `logger.error`, UI. The alert path never throws.
- No emergency override of the gate (no flag, no env bypass).
- If the diagnostics process itself cannot run (spawn error, timeout), the web start gate fails open with a `console.warn`; a diagnostics bug must not stop the app from starting. Credential failures always block.
- The web UI must stay accessible (this is an accessibility tool and `web/` lints with `jsx-a11y`): `role="alert"` for blocking errors, `role="status"` for the banner, a `<caption>` and `scope` on table headers, real `<button>`s.
- Do not run any database command. Commit only when the user has authorised commits; commit steps below apply then.

## Review Focus

1. A `.env` value with surrounding quotes/whitespace, or `JIRA_BASE_URL` with a trailing slash, still produces a correct request URL (Task 1).
2. A service that never answers yields `unreachable` after the timeout instead of hanging the run (Task 1).
3. A server that echoes the token back in its error body does not leak it into `message`, the saved cache, or the alert email (Tasks 1, 4).
4. A missing, empty, half-written or invalid-JSON `latest.json` / `alert-state.json` is treated as "no data", never a crash (Task 3).
5. Two overlapping runs produce one alert, and a Settings recipient edit applies to the next alert without restarting the web server (Tasks 3, 5).
6. SMTP broken and a critical failure at the same time still reports through the fallback and does not throw (Task 4).

---

### Task 1: Types and critical checks (Jira, GitHub, Anthropic)

**Files:**
- Create: `src/diagnostics/types.ts`, `src/diagnostics/http.ts`, `src/diagnostics/checks-critical.ts`
- Test: `src/diagnostics/checks-critical.test.ts`

**Interfaces:**
- Produces (`types.ts`):
  `type CheckId = "jira" | "github" | "anthropic" | "smtp" | "langsmith" | "slack"`;
  `type Severity = "critical" | "optional"`;
  `type CheckStatus = "ok" | "failed" | "not_configured"`;
  `type FailureKind = "auth" | "unreachable" | "missing"`;
  `interface CheckResult { id: CheckId; label: string; severity: Severity; status: CheckStatus; failureKind?: FailureKind; message: string; durationMs: number; ranAt: string }`;
  `interface DiagnosticsReport { results: CheckResult[]; blocked: boolean; warnings: CheckId[]; ranAt: string }`;
  `const CRITICAL_IDS: CheckId[]`, `const OPTIONAL_IDS: CheckId[]`.
- Produces (`http.ts`):
  `probe(url: string, init: RequestInit, timeoutMs?: number): Promise<{ ok: true } | { ok: false; kind: "auth" | "unreachable"; detail: string }>`: one retry on `unreachable`, `AbortSignal.timeout` per attempt, `detail` redacted; plus `cleanEnv(value: string | undefined): string` (trim, strip one pair of surrounding quotes) and `scrub(text: string, secrets: (string | undefined)[]): string` (removes literal secret values then `redactSecrets`).
- Produces (`checks-critical.ts`): `checkJira()`, `checkGithub()`, `checkAnthropic()`, each `(env?: NodeJS.ProcessEnv) => Promise<CheckResult>` (default `process.env`).

- [ ] **Step 1: Write failing tests** (stub global `fetch` with `vi.stubGlobal`, pass an `env` object):
  - `jira ok`: 200 on `GET {base}/rest/api/3/myself` with `Authorization: Basic base64("email:token")` → `status: "ok"`.
  - `jira trailing slash and quoted values`: `JIRA_BASE_URL='"https://x.atlassian.net/"'` requests `https://x.atlassian.net/rest/api/3/myself`.
  - `jira 401` → `failed`, `failureKind: "auth"`, message mentions `JIRA_API_TOKEN`; `jira 503` then `503` → `unreachable` and fetch called exactly twice (one retry); `jira 401` is called once (no retry on auth).
  - `jira missing vars` → `failed`, `failureKind: "missing"`, message names the missing variable(s); no fetch call.
  - `hang`: fetch never resolves (reject with `TimeoutError` DOMException when the passed `signal` aborts); with a short `timeoutMs` the check resolves `unreachable`.
  - `github`: `GET https://api.github.com/user` then `GET /repos/{owner}/{repo}` both 200 → `ok`; `/user` 401 → `auth`; `/user` 200 but repo 404 → `failed`, `auth`, message says the token cannot access `owner/repo`.
  - `anthropic`: `GET https://api.anthropic.com/v1/models?limit=1` with headers `x-api-key` and `anthropic-version: 2023-06-01`; 200 → `ok`; 401 → `auth`.
  - `no leak`: server body echoes the token (`"bad token ATATT-secret"`) → `JSON.stringify(result)` does not contain `ATATT-secret`.
  - every result has `durationMs >= 0`, `ranAt` ISO string, and the right `severity: "critical"`.
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/checks-critical.test.ts` → FAIL (modules missing).
- [ ] **Step 3: Implement** the three files per the signatures above. GitHub: also read the reason from `GITHUB_OWNER`/`GITHUB_REPO` (single repo). Messages should say what to fix (e.g. "Jira rejected the credentials (HTTP 401). Check JIRA_EMAIL matches the token's owner and that JIRA_API_TOKEN is valid.").
- [ ] **Step 4: Run** the test file → PASS. Run `npx tsc --noEmit` → no errors.
- [ ] **Step 5: Commit** `feat(diagnostics): add types and critical service checks`.

### Task 2: Optional checks (SMTP, LangSmith, Slack)

**Files:**
- Create: `src/diagnostics/checks-optional.ts`
- Test: `src/diagnostics/checks-optional.test.ts`

**Interfaces:**
- Consumes: `CheckResult`, `probe`, `cleanEnv`, `scrub` from Task 1.
- Produces: `checkSmtp(env?, createTransportImpl?)`, `checkLangsmith(env?)`, `checkSlack(env?)`, each returning `Promise<CheckResult>` with `severity: "optional"`.

- [ ] **Step 1: Write failing tests**:
  - `smtp not_configured` when `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` unset (no transport created).
  - `smtp ok` when an injected fake transport's `verify()` resolves; `smtp EAUTH` (error with `code: "EAUTH"`) → `failed`, `auth`; `ECONNECTION`/timeout → `failed`, `unreachable`; port 465 creates the transport with `secure: true`, else `false`; `connectionTimeout` is 10 000.
  - `langsmith`: key unset → `not_configured`; `LANGSMITH_TRACING_V2` not `"true"` → `not_configured` with message "tracing disabled"; key set and tracing on → authenticated `GET` with header `x-api-key` against `{LANGSMITH_ENDPOINT or https://api.smith.langchain.com}/api/v1/sessions?limit=1` (endpoint with trailing slash or already ending `/api/v1` is not doubled); 200 → `ok`, 403 → `auth`.
  - `slack`: unset → `not_configured`; `https://hooks.slack.com/services/T/B/x` → `ok` with **no fetch call**; anything else (`http://evil`, `not a url`) → `failed`, `auth`, message "not a Slack webhook URL"; the webhook URL never appears in `message`.
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/checks-optional.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Use nodemailer `createTransport(...).verify()` directly; do **not** import `src/integrations/email.ts` (it has import-time side effects). Before finalising the LangSmith endpoint, verify it once by hand with the real `.env` values (read-only GET) and adjust the path if the API answers 404.
- [ ] **Step 4: Run** the test file → PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(diagnostics): add optional service checks`.

### Task 3: Cache, alert state and run lock

**Files:**
- Create: `src/diagnostics/store.ts`
- Test: `src/diagnostics/store.test.ts`

**Interfaces:**
- Consumes: `DiagnosticsReport`.
- Produces: `diagnosticsDir(): string` (`DIAGNOSTICS_DIR` or `join(process.cwd(), "logger", "diagnostics")`); `readReport(): DiagnosticsReport | null`; `writeReport(r: DiagnosticsReport): void` (write temp file then rename); `interface AlertState { signature: string; sentAt: string }`; `readAlertState(): AlertState | null`; `writeAlertState(s: AlertState | null): void` (`null` clears); `withRunLock<T>(fn: () => Promise<T>, opts?: { staleMs?: number; waitMs?: number }): Promise<{ ran: true; value: T } | { ran: false }>`: creates `run.lock` (pid + timestamp, stale after 60 s); if a fresh lock exists, polls until released (max `waitMs`, default 60 s) and returns `{ ran: false }` so the caller reuses the cache.

- [ ] **Step 1: Write failing tests** (temp dir via `DIAGNOSTICS_DIR`, `fs.mkdtempSync`):
  - round-trip `writeReport`/`readReport`; `readReport()` returns `null` when the file is missing, empty, `"{"` (half-written), or valid JSON of the wrong shape (no `results` array).
  - `readAlertState()` returns `null` for missing/corrupt; `writeAlertState(null)` makes it `null` again.
  - `writeReport` leaves no `*.tmp` file behind.
  - `withRunLock`: two concurrent calls with a slow `fn` → exactly one `ran: true`, the other `ran: false` after the first finishes; a lock file older than `staleMs` is taken over; the lock is released when `fn` throws.
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/store.test.ts` → FAIL.
- [ ] **Step 3: Implement** with `node:fs` sync calls and `openSync(..., "wx")` for the lock.
- [ ] **Step 4: Run** → PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(diagnostics): add result cache, alert state and run lock`.

### Task 4: Alerting (and `sendEmail` success signal)

**Files:**
- Modify: `src/integrations/email.ts` (`sendEmail` and `sendErrorAlertEmail` return `Promise<boolean>`: `true` only when sent; `false` when SMTP is unconfigured or sending failed; existing callers ignore the value)
- Create: `src/diagnostics/alert.ts`
- Test: `src/diagnostics/alert.test.ts`

**Interfaces:**
- Consumes: `DiagnosticsReport`, `readAlertState`, `writeAlertState` (Task 3).
- Produces: `signatureOf(report: DiagnosticsReport): string | null` (sorted `id:kind` for failed critical checks joined by `|`, e.g. `github:auth|jira:unreachable`; `null` when not blocked); `maybeSendAlert(report: DiagnosticsReport, now?: number): Promise<"sent" | "fallback" | "skipped" | "cleared" | "none">`; `sendTestAlert(): Promise<boolean>`.

- [ ] **Step 1: Write failing tests** (mock `../integrations/email.js` and `../lib/notify.js`; temp `DIAGNOSTICS_DIR`):
  - `signatureOf` is order-independent and `null` for a healthy report or one with only optional failures.
  - blocked report, no prior state → email sent once with subject containing the failing labels (`Jira`, `GitHub`), body lists each failure's kind and message, state stored → `"sent"`.
  - same signature 1 h later → `"skipped"`, email not called; 25 h later → `"sent"` again; different signature → `"sent"`.
  - healthy report after a stored signature → state cleared → `"cleared"`; healthy with no state → `"none"`.
  - optional-only failures → never email → `"none"`.
  - `sendErrorAlertEmail` resolves `false` → `notifySlack` called with a summary line and result `"fallback"`; when `notifySlack` also throws, still resolves `"fallback"`, nothing thrown, state **not** stored (so the next run retries).
  - email body does not contain a secret value that was present in a check message (messages are already scrubbed; assert `redactSecrets` is applied to the body anyway).
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/alert.test.ts` → FAIL.
- [ ] **Step 3: Implement.** `src/lib/notify.ts` imports the database client, so load it with `await import("../lib/notify.js")` inside a try/catch only on the fallback path; never import it at module top. `sendTestAlert` sends `[TEST] ForgeAI diagnostics test alert` through `sendEmail` and returns its boolean.
- [ ] **Step 4: Run** `npx vitest run src/diagnostics src/lib` → PASS (existing email-dependent tests still pass); `npx tsc --noEmit` clean.
- [ ] **Step 5: Commit** `feat(diagnostics): add deduplicated critical-failure alerting`.

### Task 5: Runner and standalone diagnostics CLI

**Files:**
- Create: `src/diagnostics/run.ts`, `src/diagnostics/load-env.ts`, `src/diagnostics/cli.ts`
- Modify: `package.json` (script `"diagnose": "tsx src/diagnostics/cli.ts"`)
- Test: `src/diagnostics/run.test.ts`

**Interfaces:**
- Consumes: all checks (Tasks 1-2), store (Task 3), alert (Task 4).
- Produces: `runDiagnostics(opts?: { scope?: "all" | "critical"; alert?: boolean }): Promise<DiagnosticsReport>`: default scope `"all"`, `alert` true. Under `withRunLock`: runs the selected checks in parallel, merges with the previous cached report (entries not run keep their own `ranAt`), computes `blocked` (any critical `failed`) and `warnings` (optional ids that are `failed` or `not_configured`), `writeReport`, then `maybeSendAlert`. If the lock was held (`ran: false`) it returns the freshly written cache.
- `cli.ts` usage: `tsx src/diagnostics/cli.ts [--critical-only] [--test-alert]`. Prints a readable table; exit code 0 when it ran (even if blocked), 2 for `--test-alert` when the email was not sent, 1 on an unexpected crash. `load-env.ts` calls `dotenv` `config({ override: true })` and `cli.ts` imports it **first**, so a spawned process picks up `.env` edits (Settings recipients) instead of the parent's stale environment.

- [ ] **Step 1: Write failing tests** (mock the check modules and alert):
  - scope `"all"` runs all six checks; scope `"critical"` runs only the three critical ones and keeps the previous optional entries (with their old `ranAt`) in the written report.
  - `blocked` true iff a critical check is `failed`; an optional failure alone gives `blocked: false` and `warnings` containing it; `not_configured` optional is in `warnings`.
  - a check that throws is reported as `failed`/`unreachable` for that id rather than rejecting the whole run.
  - `alert: false` never calls `maybeSendAlert`; default calls it once with the report.
  - two concurrent `runDiagnostics()` calls → checks executed once, `maybeSendAlert` called once, both resolve to the same report.
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/run.test.ts` → FAIL.
- [ ] **Step 3: Implement** `run.ts`, `load-env.ts`, `cli.ts`, and the npm script.
- [ ] **Step 4: Run** the test file → PASS. Then run `npm run diagnose` once against the real `.env` (reads only; sends an alert email only if a critical check fails, which is the intended behaviour) and confirm it prints a table with all six services and creates `logger/diagnostics/latest.json`.
- [ ] **Step 5: Commit** `feat(diagnostics): add runner and standalone diagnose CLI`.

### Task 6: Gate in the main CLI

**Files:**
- Modify: `src/cli/index.ts` (the `program.hook("preAction", ...)` at ~line 67)
- Test: `src/diagnostics/gate.test.ts` (tests an exported helper)
- Create: `src/diagnostics/gate.ts`

**Interfaces:**
- Consumes: `runDiagnostics` (Task 5), `formatCycleFailedSentinel` from `src/orchestrator/failure-category.ts`.
- Produces (`gate.ts`): `UNGATED_COMMANDS: Set<string>` = `scan:rules`, `cost-report`; `criticalGate(commandName: string): Promise<{ allowed: true } | { allowed: false; reason: string; failures: CheckResult[] }>`: returns allowed immediately for ungated commands; otherwise `runDiagnostics({ scope: "critical" })`.

- [ ] **Step 1: Write failing tests**: ungated command makes no `runDiagnostics` call; gated command with a healthy critical report → `allowed: true`; blocked report → `allowed: false` with a `reason` naming each failing service and kind (single line) and `failures` listing them; optional-only failures → allowed.
- [ ] **Step 2: Run** `npx vitest run src/diagnostics/gate.test.ts` → FAIL.
- [ ] **Step 3: Implement `gate.ts`; wire it in `src/cli/index.ts`.** In `preAction(thisCommand, actionCommand)`, call `criticalGate(actionCommand.name())` **before** `initObservability()`. When not allowed: `logger.error`, print `formatCycleFailedSentinel("diagnostics", reason)` to stdout (so the dashboard shows it), close the cycle row if `actionCommand.opts().cycleId` is set (same `update iterationCycles set endedAt` pattern as the startup block at the top of the file; this uses the existing `db` import and is an update of the run's own row, not a deletion), then `process.exit(1)`.
- [ ] **Step 4: Run** `npx vitest run` (whole suite) → PASS; `npx tsc --noEmit` clean. Manual check: temporarily run `JIRA_API_TOKEN=bad npm run triage` (env var on the command line, `.env` untouched) and confirm it exits 1 with the `CYCLE_FAILED: diagnostics |` line and does not start triage.
- [ ] **Step 5: Commit** `feat(diagnostics): block CLI commands when critical credentials fail`.

### Task 7: Web library and API routes

**Files:**
- Create: `web/lib/diagnostics.ts`, `web/app/api/diagnostics/route.ts`, `web/app/api/diagnostics/run/route.ts`, `web/app/api/diagnostics/test-alert/route.ts`
- Test: `web/lib/diagnostics.test.ts`

**Interfaces:**
- Produces (`web/lib/diagnostics.ts`; mirrors the `src/diagnostics/types.ts` types with a comment saying so, since `web/` is a separate package):
  `readCachedReport(): DiagnosticsReport | null` (reads `latest.json` under `DIAGNOSTICS_DIR` or `{ORCHESTRATOR_REPO_ROOT || ../}/logger/diagnostics`; same invalid-file tolerance as Task 3);
  `getBlockingFailures(report: DiagnosticsReport | null): CheckResult[]` (failed critical results; `[]` for `null`);
  `getWarnings(report: DiagnosticsReport | null): CheckResult[]` (optional results that are `failed` or `not_configured`);
  `isStale(report: DiagnosticsReport | null, now?: number): boolean` (older than 1 h; `false` for `null`);
  `runDiagnosticsCli(args: string[], timeoutMs?: number): Promise<{ exitCode: number } | { error: string }>`: spawns `process.execPath node_modules/tsx/dist/cli.mjs src/diagnostics/cli.ts ...args` with `cwd` = repo root (same resolution as `web/lib/process-runner.ts`), never throws;
  `evaluateStartGate(): Promise<{ allowed: true } | { allowed: false; failures: CheckResult[] }>`: `runDiagnosticsCli(["--critical-only"])`, then `readCachedReport()`; if the CLI errored or there is no readable report → `{ allowed: true }` plus `console.warn` (fail open); else blocked iff `getBlockingFailures` is non-empty.
- Routes: `GET /api/diagnostics` → `{ report }` (cache only, no external calls). `POST /api/diagnostics/run` → runs the CLI (all checks) then returns `{ report }` (500 `{ error }` if the CLI errored). `POST /api/diagnostics/test-alert` → CLI `--test-alert`; `{ sent: boolean }`; module-level rate limit of one call per 60 s, otherwise 429 `{ error: "rate_limited", retryAfterSeconds }`.

- [ ] **Step 1: Write failing tests** for the pure functions: `getBlockingFailures`/`getWarnings` (critical vs optional, `ok` excluded, `null` → `[]`), `isStale` boundaries (59 min false, 61 min true), `readCachedReport` with a temp dir (valid, missing, invalid JSON, wrong shape), `evaluateStartGate` with `runDiagnosticsCli` mocked (blocked report → not allowed with failures; healthy → allowed; CLI error → allowed + warn; optional failures only → allowed). Do not test the route handlers directly (the vitest config does not cover `web/app`).
- [ ] **Step 2: Run** `npx vitest run web/lib/diagnostics.test.ts` → FAIL.
- [ ] **Step 3: Implement** the library and three thin route handlers (`export const dynamic = "force-dynamic"` on the GET route so it is never cached).
- [ ] **Step 4: Run** `npx vitest run web/lib/diagnostics.test.ts` → PASS; `cd web && npm run typecheck` → clean.
- [ ] **Step 5: Commit** `feat(diagnostics): add web diagnostics library and API routes`.

### Task 8: Gate in `POST /api/workflow/start`

**Files:**
- Modify: `web/app/api/workflow/start/route.ts` (after the `mode` parsing, before the `getActiveRun()` check so nothing is inserted or spawned when blocked)
- Modify: `web/lib/types.ts` (add `DiagnosticsBlockedResponse { error: "diagnostics_failed"; failures: { id: string; label: string; failureKind?: string; message: string }[] }`)

**Interfaces:**
- Consumes: `evaluateStartGate` (Task 7).
- Produces: HTTP 503 with `DiagnosticsBlockedResponse` when blocked; no `iteration_cycles` row, no spawn.

- [ ] **Step 1: Add the gate** call and the 503 response; the route keeps its existing behaviour otherwise (the `?test=true` dev path is also gated).
- [ ] **Step 2: Verify manually** with the dev server: with a bad `JIRA_API_TOKEN` in the real `.env`, `curl -i -X POST http://localhost:3000/api/workflow/start` returns 503 `diagnostics_failed` listing Jira, and `GET` of the runs list shows no new cycle. With all credentials healthy it returns 202 as before (do not leave a run going: start with mode `scan` is still a real run, so only do this check if the user is happy to run a scan).
- [ ] **Step 3: Run** `cd web && npm run typecheck && npm run lint` → clean.
- [ ] **Step 4: Commit** `feat(diagnostics): block workflow start when critical credentials fail`.

### Task 9: UI: banner, Start button, Settings panel

**Files:**
- Create: `web/components/diagnostics-banner.tsx`, `web/components/diagnostics-panel.tsx`
- Modify: `web/app/layout.tsx` (banner rendered between `<nav>` and `{children}`), `web/components/start-workflow-button.tsx`, `web/app/settings/page.tsx` (panel below the recipients card), `web/app/globals.css` (banner and table styles, reusing existing design tokens and the `.settings-status` look)

**Interfaces:**
- Consumes: `GET /api/diagnostics`, `POST /api/diagnostics/run`, `POST /api/diagnostics/test-alert`, and `getBlockingFailures`/`getWarnings`/`isStale` from `web/lib/diagnostics.ts`.
- Behaviour:
  - **Banner** (client component): fetches the cached report on mount; renders nothing when there are no warnings or no report; otherwise one `role="status"` block listing each optional problem as "SMTP: login failed (auth)" / "LangSmith: not configured", with a link to `/settings`. Never calls external services.
  - **Start button**: fetches the cached report on mount; when `getBlockingFailures` is non-empty the button is `disabled` with `aria-describedby` pointing at a `role="alert"` paragraph naming each failing service and its message. A 503 `diagnostics_failed` from the start route is shown the same way and the cached report is refetched. A missing report leaves the button enabled.
  - **Panel**: table (`<caption>`, `<th scope>`) of service, severity, status, message, last-run time; "Last checked X ago" with a "may be out of date" hint when `isStale`; "No diagnostics have been run yet" when there is no report; **Run diagnostics** button (disabled while running, label "Running...", updates the table from the response); **Send test alert** button showing success, "email not sent", or the 429 retry time in a `role="status"` message.

- [ ] **Step 1: Implement** the components and CSS following existing component conventions (`"use client"`, plain `fetch`, existing class names such as `button-primary`).
- [ ] **Step 2: Run** `cd web && npm run lint && npm run typecheck` → clean (`jsx-a11y` rules pass).
- [ ] **Step 3: Verify in the browser** with `npm run dev` in `web/` (start the dev server and use the real UI): with the current real `.env` (Jira token rejected) click **Run diagnostics** on Settings → Jira shows failed and an alert email attempt is logged; the Dashboard's Start button is disabled with the Jira error; the banner appears on Dashboard/Settings/Logs/About for any optional problem. Then confirm each other state by temporarily editing the relevant `.env` value (the diagnostics CLI reads `.env` with override, so shell variables will not work here; note the original value first and restore it afterwards, and never print secrets), and confirm keyboard-only operation of both buttons. Report honestly if the browser cannot be driven; do not claim UI verification without doing it.
- [ ] **Step 4: Commit** `feat(diagnostics): add diagnostics banner, start-button block and settings panel`.

### Task 10: Run on web-server start, docs and full verification

**Files:**
- Create: `web/instrumentation.ts`
- Modify: `README.md` (short "System diagnostics" section: what is checked, critical vs optional, `npm run diagnose`, where results are cached, that alerts go to the Settings recipients)

**Interfaces:**
- Consumes: `runDiagnosticsCli` (Task 7).
- Produces: `export async function register()` in `web/instrumentation.ts`: when `process.env.NEXT_RUNTIME === "nodejs"` and a `globalThis` flag is not already set, fire-and-forget `runDiagnosticsCli([])` with a `.catch` that only `console.warn`s. Must never throw or delay server start.

- [ ] **Step 1: Implement** `instrumentation.ts` (Next 15 loads it automatically; no config flag needed).
- [ ] **Step 2: Verify**: delete nothing; note the current mtime of `logger/diagnostics/latest.json`, restart the web dev server, confirm the mtime updated and the server started normally.
- [ ] **Step 3: Full verification**: `npx vitest run` (all tests pass), `npx tsc --noEmit` and `cd web && npm run typecheck && npm run lint` (clean). Re-read the spec's Goals and Anti-goals and tick each against the running app: critical block (button, start route, CLI), optional banner on every page, alert email to Settings recipients with dedupe, no secrets in UI/emails/logs (grep `logger/diagnostics/*.json` and the alert body for the Jira token prefix `ATATT`).
- [ ] **Step 4: Commit** `feat(diagnostics): run on web start; document system diagnostics`.
