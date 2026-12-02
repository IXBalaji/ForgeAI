# Accessibility Remediation Agent System

Autonomous scan → triage → fix → review → deploy → loop → release, currently
pointed at [`employee-leave-management-system`](https://github.com/IXBalaji/employee-leave-management-system)
via `PROJECT_KEY="ELMS"`. The codebase is reusable across target projects —
every per-project label (branch prefix, PR titles, Jira project) derives from
`PROJECT_KEY`, never hardcoded.

Architecture rationale (LangGraph orchestrator + Postgres checkpointer instead
of a separate job queue, Claude Agent SDK per agent, single human checkpoint at
the end-of-cycle PR) lives in the earlier design-session doc.

## Stack

Node.js 22+, TypeScript, LangGraph (+ its Postgres checkpointer), Claude Agent SDK,
Drizzle ORM, Playwright + axe-core + Pa11y + a Claude vision pass,
Jira REST v3, GitHub REST API, SendGrid, OpenTelemetry. See `.env.example` for
every credential each piece needs — everything beyond `DATABASE_URL` and the
target-app vars is optional and degrades gracefully (a clear console warning,
not a crash) when unconfigured.

## Setup

```bash
npm install
cp .env.example .env
```

Fill in `.env`:

| Var | Required for |
|---|---|
| `PROJECT_KEY` | everything — the source of truth for branch/PR/Jira labeling |
| `DATABASE_URL` | everything — the system of record |
| `TARGET_REPO_PATH` | Developer/Reviewer agents (git worktrees, diffs) |
| `TARGET_FRONTEND_URL`, `TARGET_SCAN_ROUTES` | Scanner agent |
| `ANTHROPIC_API_KEY` | Developer agent's fix, Reviewer agent's adversarial review, the vision scan source |
| `CLAUDE_DEVELOPER_MODEL`/`_EFFORT`, `CLAUDE_REVIEWER_MODEL`/`_EFFORT` | optional — model/effort tiering, defaults to Sonnet |
| `CLAUDE_REQUEST_TIMEOUT_MS`, `CLAUDE_MAX_RETRIES` | optional — per-request timeout (default `120000`) and total attempts per direct Claude call (default `4`); see [Error handling and retries](#error-handling-and-retries) |
| `SCAN_PA11Y`/`SCAN_VISION` | optional — set to `"false"` to disable a scan source |
| `JIRA_*` | Triage agent's ticket creation — without it, tickets are still created in Postgres, just not in Jira |
| `GITHUB_*` | Developer agent's PR, Deploy agent's merge + rollback tag, Release agent's final PR |
| `SLACK_WEBHOOK_URL`, `SENDGRID_API_KEY`/`EMAIL_*` | Release agent's notification — without either, the report just prints to console |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | optional — leave unset to trace to the console only |
| `LANGSMITH_TRACING_V2`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT` | optional — LangSmith tracing of every agent end to end (scan/triage/developer/reviewer/deploy/release are all `traceable()`-wrapped, plus the two Claude Agent SDK model calls) |

This deployment uses a **local PostgreSQL server** (not Docker) — a dedicated
database, separate from the target app's own database:

```bash
# one-time, if the DB doesn't exist yet: createdb elms_a11y (or via psql/pgAdmin)
npm run db:generate   # generate SQL from src/db/schema.ts
npm run db:migrate    # apply it
```

Start the target app in a separate terminal so the Scanner has something to hit
(or point `TARGET_FRONTEND_URL` at an already-hosted environment):

```bash
cd "../EmployeeLeaveManagement/backend" && npm run dev   # http://localhost:4000
cd "../EmployeeLeaveManagement/frontend" && npm run dev  # http://localhost:5173
```

## Running an agent standalone

Every agent is a plain function with a matching CLI subcommand — this is what
"any agent runs independently" means (see architecture doc §01/§02): the
orchestrator graph is a convenience wrapper, not a dependency.

```bash
npm run scan                              # Playwright + axe-core against src/scan/tests, writes a11y-reports/*.json
npm run triage:reports                    # Triage the JSON reports above into Jira tickets + local DB
npm run sync:jira                         # Pull any open Jira tickets not yet tracked locally into the DB
npm run fix:all                           # Developer agent against every open ticket in the local DB
npm run review -- --attempt <fixAttemptId>
npm run deploy -- --attempt <fixAttemptId>
npm run release -- --cycle <cycleId>
```

Two older, DB-only equivalents of scan/triage are also still wired up as standalone
CLI subcommands (`npm run scan:agent`, `npm run triage -- --scan-run <scanRunId>`) —
they predate the report-based flow above and aren't part of `orchestrate`, but
remain independently invocable per the "any agent runs independently" design.

## Running the full autonomous cycle

```bash
npm run orchestrate   # alias: npm run pipeline
```

Drives the LangGraph state machine end to end: scan (Playwright) → triage the
JSON reports into tickets → sync any pre-existing open Jira tickets → fan out
to every open ticket (Developer → Reviewer, retry once on rejection, park on a
second rejection, hold out of merge on a scope-guard flag) → Deploy on approval
→ loop back to scan → Release once nothing is left auto-retriable. The **only**
human step is reviewing the PR the Release agent opens at the end — it lists
what was fixed, what's parked (failed twice — full attempt history attached),
and what's flagged (scope guard held it out of the merge).

**Known risk, not yet fixed:** the loop currently only routes back to `scan` via
the `deploy` edge. If a whole wave of tickets ends parked/flagged with none
deployed, the graph has no path back to `scan` and never reaches `release`.
There's also no cap on how many times the outer loop can run if triage keeps
surfacing tickets — needs fixing in `orchestrator/graph.ts` before a full
unattended run is trustworthy.

## Cycles, tickets and the parent Epic

Every cycle gets its own Jira **Epic**, and every ticket Triage files in that
cycle belongs to that Epic. Tickets carry the label `cycle-<id>` and a
`tickets.cycle_id` column.

- Tickets are **never reused across cycles**: an open, parked or done ticket
  from an earlier cycle is not reopened, matched or updated - a new cycle files
  its own.
- Tickets **are** reused within a cycle. The loop re-triages after every merge,
  so a category's ticket is matched in any status: open/in-progress/in-review
  tickets absorb fresh issues, a done ticket whose violation resurfaced is
  reopened in place, and parked/flagged tickets are left alone.
- The Epic is **closed with a summary comment at every cycle end** - completed,
  failed or abandoned (ticket counts by status, plus the failed step and reason
  for a failure). Resuming a failed cycle reopens its Epic.

## Incomplete cycles and resume

A cycle is **incomplete** when its run failed (a failed step is recorded) or
died without finishing (it never ended and nothing holds the run lock - it is
recorded as a transient `process_stalled` failure). A cycle that ended
normally, or was abandoned, is not incomplete.

Starting a run (`npm run pipeline`, or Start in the web UI) while the latest
full-mode cycle is incomplete **continues that cycle** - same cycle id, Epic and
tickets, picking up from the failed step - instead of creating a duplicate
cycle with duplicate tickets.

```bash
npm run pipeline -- --fresh        # abandon the incomplete cycle (Epic closed as abandoned, tickets left) and start a new one
npm run pipeline -- --force        # continue even though the failure was classified permanent
npm run dev -- resume <cycleId>    # resume one specific failed cycle (add --force for a permanent error)
```

(`pipeline` and `dev` are `tsx src/cli/index.ts orchestrate` and
`tsx src/cli/index.ts`; the subcommands are
`orchestrate [--cycle-id <id>] [--mode <mode>] [--fresh] [--force]` and
`resume <cycleId> [--force]`.)

A permanent failure (bad credentials, a request that will never succeed) blocks
the automatic continue until the cause is fixed: re-run with `--force`, or use
`--fresh`. `--force` only overrides that permanent-error check - it never
resumes an abandoned or normally-finished cycle.

The failure record on the cycle holds the **failed step**, the **error
category** (see below), the message and the Anthropic **request id** when there
is one. The web UI shows it with a **Resume** action (plus **Resume anyway
(force)** for permanent errors, after confirmation) on the run page and in the
history step detail, and a **Start fresh** action for abandoning the incomplete
cycle.

## Error handling and retries

Errors from Claude, Jira, GitHub and the network are classified:

| Class | Meaning | Retried |
|---|---|---|
| `transient` | 5xx / 408 / 409, connection resets, timeouts | yes |
| `rate_limited` | HTTP 429 | yes, honouring `retry-after` |
| `bad_output` | unusable model output (truncated by `max_tokens`, empty) | yes |
| `permanent` | other 4xx, auth failures | no |
| `refusal` | the model declined | no |

Retries use exponential backoff with full jitter, capped at 60 s per wait; a
`retry-after` header takes precedence. Direct Claude calls run with the SDK's
own retries disabled (ForgeAI's classified retry is the only layer), a
per-request timeout, and output validation. Env vars:

- `CLAUDE_REQUEST_TIMEOUT_MS` - per-request timeout, default `120000`.
- `CLAUDE_MAX_RETRIES` - **total attempts** per call (not extra retries),
  default `4`.

The issue classifier's heuristic fallback is used only after those retries are
exhausted, and it logs `classifier.fallback_used` with the error kind, request
id and attempt count. A failure that survives its retries fails the step and the
cycle (recorded as above) so it can be resumed.

## Single-run guard

Only one cycle can run at a time. A run takes a **Postgres session-level
advisory lock** (key `7311001`, per database) on a dedicated connection for its
whole duration; Postgres releases it automatically if the process dies. It
applies to the CLI and the web server alike - a second start is refused with
"Another cycle is running", and that refusal is not recorded as a cycle failure.

Caveats: advisory locks are unreliable behind **PgBouncer in transaction-pooling
mode**, and the lock is lost if the server drops the idle connection. Use a
**direct** (non-pooled) connection for `DATABASE_URL`.

## Cycle history

The web UI has a **/history** page listing recent cycles and
**/history/<cycleId>** for one cycle. The cycle page shows:

- a **swimlane** of agent steps (one lane per agent) with status glyphs and
  text labels (success, failed, retried, running, skipped), retry attempt
  numbers, and a step detail panel (error category/message, request id, model,
  token counts, branch, and a Resume action for the resumable failed step);
- a **ticket timeline** of each ticket's status history (who moved it, when,
  and why).

Long idle gaps (longer than the larger of 10 minutes or 20% of the cycle's span,
e.g. while a failed cycle waited to be resumed) are collapsed into a dashed
break on the axis, labelled with the idle time.

## Database migration

This change ships an **additive** migration (`drizzle/0005_wandering_toro.sql`):
new `cycle_steps` and `ticket_status_history` tables, new nullable columns on
`iteration_cycles` (failure record, `epic_closed_at`, `lock_acquired_at`) and
`tickets.cycle_id`, plus indexes and foreign keys. It contains no destructive
statements.

**Apply it before running the new code:**

```bash
npm run db:migrate
```

The code selects the new columns, so running against an unmigrated database
fails. Cycles created before the migration have tickets with no `cycle_id`, so
they show no tickets or steps in the web UI.

## What's real vs. what needs verification

- **Verified against the real target app and a real local Postgres:** Scanner
  (axe-core + Lighthouse; Pa11y currently crashes on this specific SPA — a
  `.replace()` error inside HTML CodeSniffer's injected runner, contained by
  `Promise.allSettled` so it doesn't break the rest of the scan, but
  contributes 0 findings), Triage (categorization, dedup, one epic per cycle), Developer's git-worktree mechanics (branch/worktree creation against
  the real repo).
- **Functional but gated on credentials, degrades gracefully:** Jira ticket
  creation, GitHub PR/merge/rollback-tag, Slack + email notifications.
- **Needs a sanity check before first run:** the Claude Agent SDK call sites in
  `development/developer-agent.ts` and `review/adversarial-review.ts`, the
  vision scan source, and the LangGraph API usage in `orchestrator/graph.ts` —
  all written from general knowledge of these libraries, not their live docs.
  Run `npm run fix -- --ticket <id>` on one ticket by hand first and fix any
  API-shape mismatches the compiler/runtime surfaces before trusting
  `npm run orchestrate` on a full cycle.
- **Never executed once:** the LangGraph orchestrator itself, and the
  ephemeral-preview build/serve path in `review/ephemeral-preview.ts`.
- **Test gate reality check:** `backend/package.json`'s `test` script is
  currently a placeholder (`exit 1`) and `frontend/package.json` has none at
  all — the Reviewer agent's test gate detects and skips this rather than
  blocking every fix forever, but it means the test gate isn't actually
  protecting anything yet. Add real tests to the target repo before relying on it.
- **No sandboxing beyond git worktrees.** Considered and deliberately removed —
  isolation currently relies on each ticket getting its own worktree directory,
  not container/process isolation. Fine for one ticket at a time; revisit if
  running tickets concurrently.

## System diagnostics

Before (and independently of) any run, ForgeAI makes a real, cheap call to each
external service instead of only checking that its env vars are set.

- **Critical** (Jira, GitHub, Anthropic): if any fails, the web Start button is
  disabled, `POST /api/workflow/start` refuses, and the pipeline-starting CLI
  commands exit non-zero.
- **Optional** (SMTP, LangSmith, Slack): a failure never blocks; it shows as a
  warning banner at the top of every page.

```bash
npm run diagnose                  # full report
npm run diagnose -- --critical-only
npm run diagnose -- --no-alert    # check without sending any alert
npm run diagnose -- --test-alert  # send a real test alert to the Settings recipients
```

Diagnostics run when the web server starts, from the Settings page ("Run
diagnostics"), and fresh before each workflow start. The latest result is cached
in `logger/diagnostics/latest.json` (alert dedupe state in
`alert-state.json`); the banner reads only this cache and never calls external
services. On a critical failure an `[ALERT]` email goes to the recipients managed
on the Settings page (`EMAIL_TO` / `EMAIL_CC` / `EMAIL_BCC`), at most once per
24 h for an unchanged failure; if email is unavailable it falls back to Slack and
the log. Optional failures never send email. "Send test alert" posts to email and,
if `SLACK_WEBHOOK_URL` is set, Slack, and reports which channels were reached.

The web Start gate fails open if the diagnostics process itself cannot run
(credential failures always block), and credentials are re-read from `.env` for
each run (the pipeline is spawned with the fresh `.env` values).

The diagnostics endpoints have no authentication, like the rest of the app; the
POST routes only check that the request is same-origin.

## Directory layout

```
src/
  types/, db/, lib/     shared Zod schemas, Drizzle schema/client, exec/notify/config utils
  integrations/         cross-cutting external adapters: jira.ts, github.ts, email.ts, observability.ts
  scan/                 axe-scan.ts (pure primitive), pa11y-scan.ts, vision-scan.ts,
                         scanner-agent.ts (DB-only path), tests/ (Playwright specs → a11y-reports/*.json)
  triage/               categorize.ts, triage-agent.ts (DB path), triage-from-reports.ts +
                         jira-scanner.ts (report/Jira-sync path used by orchestrate)
  development/          prompt-builder.ts, developer-agent.ts
  review/               scope-guard.ts, test-gate.ts, adversarial-review.ts,
                         ephemeral-preview.ts, reviewer-agent.ts
  deploy/, release/     deploy-agent.ts, release-agent.ts
  orchestrator/         the LangGraph graph wiring every agent into the autonomous loop
  cli/                  subcommands calling the same agent functions directly
```
