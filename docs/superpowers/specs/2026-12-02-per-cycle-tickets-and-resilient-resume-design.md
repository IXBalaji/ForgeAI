# Per-cycle Jira tickets, parent close, and resilient resume — design

Branch: `feature/per-cycle-jira-tickets`. Size: project (two related parts, built in this order).

## Intent
1. Every remediation cycle files its own fresh Jira tickets under its own parent (Epic). Nothing from earlier cycles is overwritten or reopened. Tickets are identified by `cycleId`. The parent is closed when the cycle ends.
2. The pipeline is long-running. When a step fails, the system records which step and the real error, applies Claude/API error-handling best practices (classify, retry only transient failures, backoff + jitter, honour `retry-after`), and can resume from the failed step instead of starting over.

## Goals
- One Epic per cycle (already exists via `ensureEpic`) containing one ticket per category for that cycle.
- `tickets.cycle_id` is the source of truth; Jira tickets also carry a `cycle-<id>` label.
- Epic is closed at every cycle end (release, scan/triage finish, failure path) with a summary comment listing unresolved tickets. (Assumption — user did not choose; revisit if wrong.)
- Failed cycles record node, error category, message, request id. `resume <cycleId>` continues from the failed node.
- Transient Claude/Jira/GitHub errors auto-retry; permanent ones stop with a clear message.

## Non-goals
- No change to the scan, fix, review or merge logic itself.
- No deleting or rewriting existing database rows; migrations are additive only.
- No model fallback chain (not in the referenced article).

## Anti-goals
- Duplicate tickets inside one cycle: the loop re-triages after each merge, so reuse by category must still work *within* a cycle.
- Silent quality loss: an LLM failure must not quietly degrade to heuristic classification without being recorded.

## Constraints
- `issues.fingerprint` is globally unique. A new cycle's ticket links to issue rows created earlier; when claimed, those rows are set back to `ticketed`.
- `recoverDanglingWork` currently reuses a stranded ticket's old `epicKey`. Under the new model, stranded tickets belong to their original cycle; resume of that cycle (by id) is the supported path. Open question for the builder: what to do with stranded tickets from a *different* cycle id (proposal: leave them, close that cycle's Epic as failed).
- Jira workflow: Epic must have a "Done" transition; if absent, `transitionTicket` logs and skips (existing behaviour) — closeEpic must tolerate that and comment instead.

## Approaches considered
- Ticket identity: label-only vs **`cycle_id` column + label (chosen)**.
- Resume: LangGraph checkpoint only / own step table only / **hybrid (chosen)** — checkpoint resumes, a failure record on the cycle explains and drives retry policy.

## Design

### Part 1 — per-cycle tickets
- Migration: add `tickets.cycle_id` (nullable for old rows, FK to `iteration_cycles`), index on it.
- `triageFromReports`: look up existing tickets by `(cycle_id, category)` only. Remove the cross-cycle "reopen done ticket" path, the Jira `findExisting` update path, and update-in-place of tickets from other cycles. Create new tickets with `cycle_id`, parent = cycle Epic, label `cycle-<id>`.
- `verifyInReviewTickets`, `routeAfterTriage`, `prepareBranch`, `preProcessEmail`, release and final-report: filter by `cycle_id` instead of `epicKey`/time.
- Web (`run-status.ts`, results route, `web/lib/schema.ts`): filter by `cycle_id`.
- `TrackerProvider.closeEpic(epicKey, summaryComment)`: comment then transition to Done. Called from `releaseNode`, `finishNode`, and the failure `finally` in `_runOrchestratorCycle` (idempotent).
- `triage-agent.ts` / `jira-scanner.ts`: same cycle scoping where they create or match tickets.

### Part 2 — resilient resume
- `src/lib/errors/classify.ts`: `classifyError(err)` → `{ kind: transient | rate_limited | permanent | refusal | bad_output, retryAfterMs?, requestId? }`, covering Anthropic SDK errors (429, 529, 5xx, 401/403, 400), network/timeouts, Jira/GitHub errors.
- `withRetry`: add jitter, cap, `retry-after`, default `isRetryable` from `classifyError`. Apply to Agent SDK sessions (currently `max_retries = 0`) and `messages.create`; set explicit request timeouts.
- `issue-classifier`: retry transient failures first; fall back to heuristics only after retries, and record that it did.
- Output validation: check truncation (`stop_reason`), empty/unparseable output; treat as `bad_output` (retry once, then record).
- Schema: `iteration_cycles` gains `failed_node`, `error_category`, `error_message`, `error_request_id`, `failed_at`. Set in the graph error path; cleared on successful resume.
- Resume: `_runOrchestratorCycle` accepts a resume flag; calls `compiled.invoke(null, { configurable: { thread_id } })`. CLI `resume <cycleId>` and a web "Resume" action. Refuse resume for permanent errors until the cause is fixed. Worktree missing → fall back to existing `recoverDanglingWork` logic.
- Logging per article: request id, error kind, retry count, final status, model — no private content.

### Part 3 — incomplete cycles are continued, not duplicated
A cycle is **complete** only when it ended normally (release, or scan/triage finish). A cycle that crashed, failed, or was stalled is **incomplete**: its tickets (never started, or partly fixed, e.g. 2 of 5 done) belong to it and are still its work.
- Starting a run while an incomplete cycle exists **continues that cycle** (same `cycleId`, same Epic, same tickets) via the resume path. Only its unresolved tickets (`open`/`in_progress`/`in_review`) are worked; `done` ones are left. Fresh per-cycle tickets are created only when the previous cycle is complete.
- Triage inside a continued cycle matches existing tickets by `(cycle_id, category)` and merges/updates — never duplicates — so "same tickets already in Jira and still open" is handled by construction.
- Partial progress: tickets committed on a branch before the failure are recovered by `recoverDanglingWork` (push → review → merge → verify); the remaining open tickets are picked up by `prepareBranch` afterwards. Any failure mid-batch is retryable via resume.
- The web start route today marks a stalled run as ended (`endedAt = now`), which makes a crashed cycle look complete. It must instead record the cycle as failed/incomplete (failure columns, `endedAt` left null) and offer/perform continue.
- Override: "Start fresh" abandons the incomplete cycle: closes its Epic with an "abandoned" comment, sets `endedAt`, leaves its tickets untouched, and starts a new cycle with new tickets.
- Open for the builder: how "continue vs start fresh" is surfaced in the UI (proposal: default Continue; Start fresh as secondary action).

### Part 4 — single-run guarantee (database guard)
Decision: keep **one cycle at a time** (parallel cycles are out of scope: shared target repo/`qa` branch, shared `a11y-reports/`, globally unique fingerprints, and `recoverDanglingWork` all assume it).
- The orchestrator process takes a **Postgres session-level advisory lock** (`pg_try_advisory_lock(<fixed key>)`) on a dedicated `pg` client it holds for the whole run. If the lock is not obtained it exits immediately with a clear "another cycle is running (cycle <id>)" error. The lock is released automatically if the process dies, so it is also an accurate liveness signal (better than PID checks).
- Every entry point uses it: the `orchestrate`/`resume` CLI and the web start/resume routes. The web routes probe with try-lock-then-unlock; the existing `.run/active.lock` file stays only as a short spawn-window guard.
- `findIncompleteCycle` (Part 3) treats a cycle as stalled/incomplete when `endedAt` is null and the advisory lock is free.
- The running cycle id is also written to a new nullable `iteration_cycles.lock_acquired_at` (informational, for error messages).

### Part 5 — cycle history and agent-step tracking
- New additive tables: `cycle_steps` (`cycle_id`, `agent`, `node`, `ticket_id?`, `status` running|success|failed|retried|skipped, `attempt`, `started_at`, `ended_at`, `error_category?`, `error_message?` (redacted), `request_id?`, `model?`, `input_tokens?`, `output_tokens?`, `branch?`) and `ticket_status_history` (`ticket_id`, `cycle_id`, `from_status`, `to_status`, `actor`, `at`, `note?`).
- Granularity (assumption — user did not choose; chosen for "which agent does what"): node-level steps **plus** per-ticket developer attempts, each review retry/autofix, and each Claude call (model, tokens, retry attempts).
- Written from the same node wrapper as the failure recording, and from one `setTicketStatus(ticketId, to, actor, note?)` helper that replaces direct `tickets.status` updates (and records history).
- UI: `/history` (cycle list) and `/history/[cycleId]`: agent-lane swimlane timeline, per-ticket status timeline, click-through to step detail (error, request id, model, tokens). Tailwind + SVG, no new dependency. Failed steps show a Resume button; a continued cycle renders as one timeline.

## Testing
Unit tests for `classifyError`, `withRetry` (backoff, jitter, retry-after), ticket scoping by cycle (two cycles, same category → two tickets), `closeEpic` idempotency/missing transition, and failure record + resume routing. Existing vitest suites must still pass.

## Left to the builder
File-level task breakdown, exact column names, UI placement of the Resume button, and the stranded-ticket policy above.
