# System Diagnostics — Design

Date: 2026-12-01
Status: approved by user ("start implementation"), 2026-12-01. Emergency override: none (designer's default, user did not choose the CLI-only flag).

## Intent and why

ForgeAI depends on several external credentials (Jira, GitHub, Anthropic,
SMTP, LangSmith, Slack). Today a bad credential only surfaces mid-run: for
example the Jira token is set in `.env` but Jira answers 401, and nothing
notices until the Triage stage fails. The existing `validateConfig()` in
`src/lib/preflight.ts` only checks that variables are *set*, never that they
*work*.

We add a system diagnostic that makes a real, cheap call to each service, shows
the result in the UI, blocks the pipeline when a critical credential is broken,
and emails selected recipients when that happens.

## Goals

- Real connectivity/auth check per service (not just "variable is set").
- Run on demand from the UI, automatically when the web server starts, and
  always (fresh) immediately before a workflow starts.
- **Critical** services (Jira, GitHub, Anthropic): if any fails, the pipeline
  does not start. The Start Workflow button is disabled and shows the error, and
  the Start API route and the CLI refuse independently.
- **Optional** services (SMTP, LangSmith, Slack): a failure never blocks; it
  shows as a warning banner at the top of every page.
- On a critical failure, send an alert email to the recipients already managed on
  the Settings page (`EMAIL_TO` / `EMAIL_CC` / `EMAIL_BCC`). No second recipient
  list.
- If the alert email cannot be sent (SMTP itself is broken or unset), fall back
  to Slack, the log file, and the UI.

## Non-goals

- Background timer / periodic re-checking (possible later addition).
- Persisting results in the database (no schema changes, see Constraints).
- Editing credentials from the UI, or auto-fixing anything.
- Checking local `git` binary/SSH setup; "Git" here means the GitHub token.

## Anti-goals (failure even if it technically works)

- A secret appearing in the UI, logs, API responses, or alert emails.
- Alert-email flooding (repeated clicks, page loads, or restarts re-sending the
  same alert).
- An optional service being down blocks the pipeline.
- A hung external service freezing the page, the Start button, or the CLI.
- Page loads calling external services (the banner must read cached results only).

## Constraints

- `CLAUDE.md`: no database schema/migration changes, no data deletion. Results
  are cached in a JSON file, not the DB.
- The web app (Next.js, `web/`) and the orchestrator (`src/`, run with `tsx`)
  are separate packages; the web app already launches the CLI by spawning
  `tsx src/cli/index.ts` (`web/lib/process-runner.ts`) and reads the root `.env`
  (`web/next.config.ts`).
- Existing building blocks to reuse: `sendErrorAlertEmail` in
  `src/integrations/email.ts`, `notifySlack` in `src/lib/notify.ts`,
  `redactSecrets` in `src/observability/sanitize.ts`, `logger`.
- `logger/` and `reports/` are git-ignored; the cache file must live in an
  ignored location.

## Approaches considered

- **A. On-demand + cached result (chosen).** Run at web-server start, on button
  click, and fresh before each workflow start; persist the latest result; banner
  and button read the cache. Trade-off: a credential that breaks between runs
  shows healthy until the next run; mitigated by the fresh critical check at
  start time.
- **B. Live check on every page load.** Always accurate but slow, rate-limit
  prone, and pages fail when an external service is down. Rejected.
- **C. Timer-based background checks.** Keeps the banner current but adds a
  background process and unattended external calls/alerts. Deferred; can be
  layered on A later.

Decision (by the user): A.

## Design

### 1. Diagnostic core (`src/diagnostics/`)

One module, used by the CLI and the web app so there is a single source of
truth.

Each check returns:
`{ id, label, severity: "critical" | "optional", status: "ok" | "failed" | "not_configured", message, durationMs }`.
`message` is human-readable and passed through `redactSecrets`; it never
contains a token. All checks run in parallel, each with a ~10 s timeout.

| Check | Severity | How |
|---|---|---|
| Jira | critical | `GET {JIRA_BASE_URL}/rest/api/3/myself` with basic auth (email:token) |
| GitHub | critical | `GET /user` and `GET /repos/{owner}/{repo}` with `GITHUB_TOKEN` |
| Anthropic | critical | cheap, non-billed auth call (e.g. `GET /v1/models`) with `ANTHROPIC_API_KEY` |
| SMTP | optional | nodemailer `transporter.verify()` (connect + auth, sends nothing) |
| LangSmith | optional | authenticated read-only call to `LANGSMITH_ENDPOINT` with `LANGSMITH_API_KEY` |
| Slack | optional | validate webhook URL format only (see calls below) |

A critical service whose variables are unset is `failed` (it is required). An
optional service whose variables are unset is `not_configured` (shown as a
notice, not an error).

The runner returns the list plus summary: `blocked` (any critical `failed`),
`warnings` (any optional `failed`/`not_configured`), `ranAt`.

### 2. Cache and alert state (file-based)

- `logger/diagnostics/latest.json`: last full result.
- `logger/diagnostics/alert-state.json`: signature of the last alerted critical
  failure set and when it was sent.

### 3. Alerting

After a run, if `blocked`:
- Build a signature from the failed critical check ids plus a short error code
  (e.g. `jira:401`, `github:401`).
- If the signature differs from the stored one, or the last alert is older than
  24 h: send `[ALERT]` email via `sendErrorAlertEmail` (subject names the failing
  services; body has per-check message, no secrets), then store the signature.
- Same signature within 24 h: do not re-send.
- When the next run is healthy, clear the stored signature so a future failure
  alerts again.
- If email is unconfigured or sending fails: `notifySlack` (if configured),
  `logger.error`, and the UI already shows the failure. Never throw out of the
  alerting path.

Optional-service failures never send email.

### 4. Where it runs

- **Web server start:** Next.js `instrumentation.ts` triggers a run (fire and
  forget; a failure here must not stop the web server).
- **"Run diagnostics" button** (Settings page): triggers a full run.
- **Start Workflow:** `POST /api/workflow/start` runs the critical checks fresh
  and returns an error (not spawning, not inserting a cycle row) if any fails.
  This is the authoritative gate; the button state is a convenience.
- **CLI:** the pipeline-starting commands run the critical checks before work
  begins and exit non-zero with the failure list (alerting as above). A `diagnose`
  command prints the full report (and `--json` for the web app).

### 5. Web integration

- `GET /api/diagnostics`: returns the cached result (no external calls).
- `POST /api/diagnostics/run`: runs all checks, updates the cache, returns the
  result. Recommended implementation: the route spawns the CLI `diagnose --json`
  (same pattern as `process-runner.ts`), so web and CLI share one implementation
  and there is no cross-package import. Builder may choose a direct import if it
  proves simpler.
- **Banner:** a client component in `web/app/layout.tsx`, shown above every page.
  Reads `GET /api/diagnostics`; lists optional-service warnings (SMTP, LangSmith,
  Slack: failed or not configured). Renders nothing when everything is fine.
  Dismissal is not persistent: it returns on reload while the problem exists.
- **Start Workflow button** (`web/components/start-workflow-button.tsx`): when
  the cached result is `blocked`, the button is disabled and an error beneath it
  names the failing critical services and the reason. If the start route returns
  the diagnostics error, show it the same way.
- **Settings page** (`web/app/settings/page.tsx`): new "System Diagnostics"
  panel: per-service status table (service, critical/optional, status, message),
  last-run time, "Run diagnostics" button, and a "Send test alert" button that
  sends a real test email to the configured recipients.

## Calls made by the designer (not discussed with the user)

- Anthropic is treated as critical, alongside Jira and GitHub (the pipeline
  cannot run without it).
- Slack is validated by URL format only; a real message is posted only from
  "Send test alert", to avoid noise on every run.
- 24 h alert cooldown for an unchanged failure.
- Cache lives in `logger/diagnostics/` as JSON (no DB change).
- "Send test alert" button exists.
- Spawn-the-CLI approach for the web run endpoint.

## Further calls made after builder review (designer's calls, mark as such)

- **Single writer.** All checks, cache writes and alerting happen in the CLI
  `diagnose` process (the web routes spawn it), so the alert logic lives in
  `src/diagnostics/` only. This also means recipients are read from the root
  `.env` fresh on every run, so edits made on the Settings page apply to the next
  alert without restarting the web server.
- **Concurrency.** Writes to `latest.json` / `alert-state.json` are atomic
  (write temp file, then rename). An in-flight guard (lock file with a short
  expiry) makes overlapping runs (server start + click + start gate, or `next dev`
  reloads) wait for or reuse the running one, so there is one check and at most one
  alert per failure signature.
- **Cache merge.** Each check result carries its own `ranAt`. The start-time gate
  runs only the critical checks, updates those entries, and leaves the optional
  entries untouched. It also triggers alerting and clears the alert signature on
  recovery, same as a full run.
- **Failure classification.** 401/403 on a credential = `auth` failure.
  Timeout, network error, 5xx and 429 = `unreachable`. Both block when the
  service is critical (the pipeline needs it either way); each check retries once
  before failing. The alert signature uses `auth`, `unreachable`, `missing`, so the
  email says whether to fix the token or wait for the service.
- **Scope of the gate.** The gate applies to commands that start work:
  `orchestrate` (what the web UI spawns) and the stage commands that call a
  critical service. Read-only commands (`diagnose`, `cost-report`) are not gated.
  The builder lists the exact commands from `src/cli/index.ts`.
- **Targets.** One repo (`GITHUB_OWNER`/`GITHUB_REPO`) and the direct Anthropic API
  with `ANTHROPIC_API_KEY`; the code has no base-URL, Bedrock or Vertex support.
- **Missing or stale cache.** No cache file = "not yet checked": the Start button
  stays enabled (the start route is authoritative) and the Settings panel says so.
  If the last run is older than 1 hour, the panel shows "last checked X ago".
- **Web auth.** The web app has no authentication today; the new routes follow
  that. The test-alert route is rate-limited to one email per 60 s on the server to
  prevent flooding.

## Left to the builder

- Exact endpoints/headers for the Anthropic and LangSmith auth checks.
- HTTP status code and error shape for the blocked start response.
- Whether the web-spawned orchestrator should skip its own CLI gate to avoid a
  duplicate run (alerts are deduped either way).
- File layout, naming, styling consistent with existing UI.
- Tests: unit tests per check with mocked `fetch`/transport, alert dedupe logic,
  and the start-route gate.
