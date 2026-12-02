# Per-cycle Jira tickets, parent close, and resilient resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every cycle files fresh Jira tickets under its own parent Epic (identified by `cycleId`), closes that Epic when the cycle ends, and can record a failed step and resume from it with classified, backoff-based retries for Claude/Jira/GitHub errors.

**Architecture:** Add `tickets.cycle_id` as the source of truth for cycle membership (plus a `cycle-<id>` Jira label) and scope all ticket lookups by it. Add a shared `classifyError` + jittered `withRetry`, apply them to every Claude call, persist failure details on `iteration_cycles`, and resume with LangGraph `invoke(null, { thread_id })`.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), drizzle-orm + Postgres, LangGraph + `PostgresSaver`, `@anthropic-ai/sdk`, `@anthropic-ai/claude-agent-sdk`, vitest, Next.js (`web/`).

**Spec:** `docs/superpowers/specs/2026-12-02-per-cycle-tickets-and-resilient-resume-design.md`

## Global Constraints

- Branch: `feature/per-cycle-jira-tickets`. Run tests with `npx vitest run <file>`; typecheck with `npx tsc -p tsconfig.json --noEmit`.
- **Database safety (user's CLAUDE.md):** migrations are additive only (`ADD COLUMN`, `CREATE INDEX`). Never write `DELETE/DROP/TRUNCATE/ALTER ... DROP COLUMN`. Generate the migration file with `npm run db:generate`, but **stop and ask the user before running `npm run db:migrate`** or any db push/reset.
- `src/db/schema.ts` and `web/lib/schema.ts` must stay in sync (a type-sync test exists; keep it green).
- Epic closing and ticket scoping must tolerate Jira not configured (`isConfigured() === false` → log, no throw) and a missing "Done" transition (existing `transitionTicket` logs and skips).
- Jira summary max 255 chars (existing `truncateSummary`); cycle label is exactly `cycle-<cycleId>`.
- Logs must not contain secrets or private content: log request id, error kind, retry count, final status, model only.

## Review Focus

- Two cycles, same category, same fingerprints → two distinct tickets, second one's issues reset to `ticketed` (not left `resolved`).
- Same cycle re-triaged after a merge → still ONE ticket per category (no duplicates inside a cycle).
- `closeEpic` called twice, or with Jira unconfigured / no Done transition → no throw, no second comment.
- Anthropic 429 with `retry-after`, 529, and a response with `stop_reason: "max_tokens"` / empty text → retried then recorded, never silently degraded to heuristic classification.
- Two start attempts at once (web + CLI, or two web requests) → exactly one runs, the other gets a clear "another cycle is running" message; killing the runner frees the lock so the next start continues the stalled cycle.
- Step/history writes failing (DB hiccup) must never fail the pipeline; legacy cycles without step rows must render in the history page.
- Next run started after a crash with 5 tickets (2 fixed, 3 untouched) → continues the same cycle and Epic, no duplicate tickets; stalled-run recovery must not mark the cycle ended.
- Resume on a cycle with no failure record, on a permanent error (401), or whose worktree is gone → clear refusal/fallback, not a crash or a restart from scratch.

---

### Task 1: Schema + migration (cycle_id and failure columns)

**Files:**
- Modify: `src/db/schema.ts` (tickets ~L44, iterationCycles ~L99), `web/lib/schema.ts` (~L43, ~L98)
- Create: `drizzle/0005_*.sql` (generated)
- Test: existing type-sync test (find with `grep -rl "web/lib/schema" src web --include=*.test.ts`)

**Interfaces:**
- Produces: `tickets.cycleId: text("cycle_id")` (nullable, `.references(() => iterationCycles.id)`, index `tickets_cycle_id_idx`); `iterationCycles.failedNode`, `.errorCategory`, `.errorMessage`, `.errorRequestId` (all nullable `text`), `.failedAt` (nullable timestamptz), `.epicClosedAt` (nullable timestamptz; used by Task 9 for idempotent epic close).

- [ ] **Step 1:** Add the columns to both schema files (iterationCycles is declared before tickets? If not, use a lazy reference `() => iterationCycles.id`).
- [ ] **Step 2:** Run `npm run db:generate`; open the generated SQL and confirm it contains only `ADD COLUMN`/`CREATE INDEX`/FK statements.
- [ ] **Step 3:** Run the type-sync test and `tsc --noEmit`. Expected: pass.
- [ ] **Step 4:** Ask the user to apply the migration (`npm run db:migrate`) — do not run it yourself.
- [ ] **Step 5: Commit** `feat(db): add tickets.cycle_id and cycle failure columns`

### Task 2: `classifyError`

**Files:**
- Create: `src/lib/errors/classify.ts`, `src/lib/errors/classify.test.ts`

**Interfaces:**
- Produces: `type ErrorKind = "transient" | "rate_limited" | "permanent" | "refusal" | "bad_output"`; `interface ClassifiedError { kind: ErrorKind; retryable: boolean; retryAfterMs?: number; requestId?: string; status?: number; message: string }`; `classifyError(err: unknown): ClassifiedError`.

- [ ] **Step 1: Tests** (name → assertion): `429 with retry-after: 7 header → rate_limited, retryable, retryAfterMs 7000`; `529 and 500/502/503 → transient, retryable`; `401/403 (Anthropic, JiraAuthError, GitHubAuthError) → permanent, not retryable`; `400 → permanent`; `ECONNRESET / ETIMEDOUT / AbortError / fetch failed → transient`; `stop_reason max_tokens error (BadOutputError) → bad_output`; `request-id header "req_abc" → requestId "req_abc"`; `unknown Error → permanent` (safe default: do not hammer).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Read `status`, `headers` (`retry-after`, `request-id`) and `error.type` off Anthropic SDK `APIError`; detect Jira/GitHub errors by class (`JiraApiError` status in message is not structured — add a `status` field to `JiraApiError` in `src/integrations/tracker/errors.ts` and use it). Export `class BadOutputError extends Error` here.
- [ ] **Step 4:** Run → PASS. **Step 5: Commit** `feat(errors): classify Claude/Jira/GitHub errors`

### Task 3: `withRetry` upgrade

**Files:**
- Modify: `src/lib/retry.ts`, `src/lib/retry.test.ts`

**Interfaces:**
- Consumes: `classifyError` (Task 2).
- Produces: `RetryOptions` gains `maxDelayMs?: number` (default 60000), `jitter?: boolean` (default `true` for `exponential`), `onRetry?: (info: { attempt: number; waitMs: number; classified: ClassifiedError }) => void`. `isRetryable` default becomes `(e) => classifyError(e).retryable`. Existing callers pass explicit options and keep working.

- [ ] **Step 1: Tests:** `waits retryAfterMs when the error carries it`; `exponential delay with jitter stays within [0, min(maxDelayMs, delay*2^n)]` (inject via `vi.spyOn(Math,"random")`, fake timers); `does not retry a permanent error (calls fn once)`; `stops after retries and rethrows last error`; `fixed backoff behaviour unchanged for existing callers`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement (full jitter: `random * cap`; `retry-after` wins over computed delay, still capped by `maxDelayMs`). **Step 4:** PASS (whole `retry.test.ts`). **Step 5: Commit** `feat(retry): jitter, retry-after, classified retryability`

### Task 4: Resilient Claude calls

**Files:**
- Modify: `src/observability/anthropic-tracing.ts` (`traceAnthropicMessagesCreate` ~L207, `traceAnthropicAgentSdkQuery` ~L262), `src/triage/issue-classifier.ts` (~L81-113), `src/scan/vision-scan.ts` (~L53-68)
- Test: `src/observability/anthropic-tracing.test.ts` (create if absent), `src/triage/issue-classifier.test.ts`

**Interfaces:**
- Consumes: `withRetry`, `classifyError`, `BadOutputError`.
- Produces: `traceAnthropicMessagesCreate` now wraps `call` in `withRetry` (`retries: 4`, `delayMs: 1000`, `backoff: "exponential"`) and constructs the client with `new Anthropic({ timeout: 120_000, maxRetries: 0 })` (retry is ours, once); after a response, throws `BadOutputError` if `stop_reason === "max_tokens"` or text is empty. `AgentSdkQueryOptions.max_retries` default changes from `0` to `3`, and between attempts the loop waits via the same backoff; permanent errors (per `classifyError`) break the loop immediately. `classifyIssues` returns heuristic results only after retries are exhausted and logs `classifier.fallback_used` with the error kind.

- [ ] **Step 1: Tests:** `messages.create retries a 529 then succeeds (2 calls)`; `does not retry 401`; `max_tokens response → BadOutputError after retries`; `agent sdk query: 3 transient failures then success; 401 aborts after 1 attempt`; `classifyIssues: 529 x4 → heuristic fallback AND fallback flag logged; success on 2nd try → LLM result used`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement as above; log `requestId`, `kind`, attempt, model in each retry (via `onRetry`). **Step 4:** PASS. **Step 5: Commit** `feat(claude): classified retries, timeouts and output validation`

### Task 5: Tracker `closeEpic` + cycle label

**Files:**
- Modify: `src/integrations/tracker/types.ts`, `src/integrations/tracker/jira.ts`, `src/integrations/tracker/jira.test.ts`

**Interfaces:**
- Produces: `TrackerProvider.closeEpic(epicKey: string, summaryComment: string): Promise<void>` — comments, then `transitionTicket(epicKey, "Done")`; wrapped in `withRetry`; never throws when unconfigured. `export function cycleLabel(cycleId: string): string` in `src/lib/config.ts` returning `cycle-${cycleId}`.

- [ ] **Step 1: Tests (jira.test.ts style):** `closeEpic comments then transitions to Done`; `no-op when unconfigured`; `missing Done transition → comment posted, no throw`; `cycleLabel("abc") === "cycle-abc"`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement; update any other `TrackerProvider` implementers/mocks (`grep -rn "implements TrackerProvider\|ensureEpic:" src`). **Step 4:** PASS. **Step 5: Commit** `feat(tracker): closeEpic and cycle label`

### Task 6: Cycle-scoped ticket creation in `triageFromReports`

**Files:**
- Modify: `src/triage/triage-from-reports.ts` (L65-103 `verifyInReviewTickets`, L176-324 loop), `src/triage/triage-from-reports.test.ts`

**Interfaces:**
- Consumes: `cycleLabel`, `tickets.cycleId`.
- Produces: `verifyInReviewTickets(cycleId: string | null, freshFingerprints: Set<string>)` filters by `tickets.cycleId` (falls back to status-only when `cycleId` is null, as today). In the loop: existing-ticket lookup is `and(eq(cycleId), eq(category), inArray(status, open|in_progress|in_review))` only; the done-reopen block, both `tracker.findExisting` calls and update-of-foreign-ticket are deleted; new tickets get `cycleId`, `epicKey`, and `labels: [...payload.labels, cycleLabel(cycleId)]`; when issue rows are reused (`Reusing existing issue`), set their `status` back to `"ticketed"`. The merge-into-existing path (same cycle) still updates the Jira ticket in place.

- [ ] **Step 1: Tests:** `cycle B creates a new ticket for a category already ticketed (done) in cycle A — createTicket called, no reopen/transition To Do`; `same cycle second triage merges into the cycle's ticket (createTicket called once total)`; `reused issue row is reset to ticketed`; `created ticket row has cycleId and Jira labels include cycle-<id>`; `verify only touches in_review tickets of this cycle`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement; `triageFromReports` already receives `opts.cycleId`. **Step 4:** PASS whole file. **Step 5: Commit** `feat(triage): file fresh tickets per cycle`

### Task 7: Scope the other ticket creators

**Files:**
- Modify: `src/triage/triage-agent.ts` (L75-170), `src/triage/jira-scanner.ts` (insert at ~L109), their tests

**Interfaces:**
- Produces: `runTriageAgent(scanRunId: string, epicKey: string | null, cycleId: string | null)`; update the caller in `src/cli/index.ts` (~L138, `cycleId` is already in scope). `triage-agent`: same scoping/removal as Task 6 (cycle-only lookup, no done-reopen, `cycleId` + label on create). `syncJiraTickets` leaves `cycleId` null but, when the Jira issue has a `cycle-<id>` label, parses it into `cycleId` (extend `TrackerIssue` with `labels: string[]` in `types.ts` and `jira.ts search`).

- [ ] **Step 1: Tests:** `triage-agent creates a new ticket in a new cycle for an existing category`; `jira-scanner sets cycleId from cycle-<id> label, null otherwise`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Step 5: Commit** `feat(triage): cycle scoping in triage-agent and jira sync`

### Task 8: Query by `cycle_id` in graph, release, web

**Files:**
- Modify: `src/orchestrator/graph.ts` (routeAfterTriage L366-370, preProcessEmail L395-398, prepareBranch L473-475, recoverDanglingWork L148/L234), `src/release/release-agent.ts` (L59-72), `src/release/final-report.ts` (L51), `web/lib/run-status.ts` (L36-43, L128-143, L216-220), `web/app/api/workflow/[cycleId]/results/route.ts` (L43), tests `src/orchestrator/graph.test.ts`, `web/lib/run-status.test.ts` (if present)

**Interfaces:**
- Produces: every filter `eq(tickets.epicKey, epicKey)` / `gte(tickets.createdAt, startedAt)` becomes `eq(tickets.cycleId, cycleId)`. `cycleTicketsCondition(startedAt, epicKey)` → `cycleTicketsCondition(cycleId: string)`. Legacy rows (cycleId null) are intentionally not shown for new cycles. `recoverDanglingWork` keeps selecting stuck tickets of any cycle but returns `cycleId` of the group so downstream filters work; stranded tickets of a different cycle than `state.cycleId` are left alone and logged (spec's stranded-ticket policy), unless resuming that cycle by id.

- [ ] **Step 1: Tests:** `routeAfterTriage releases when all tickets of THIS cycle resolved even if another cycle has open tickets`; `release report lists only this cycle's tickets`; `cycleTicketsCondition(cycleId)` SQL filters by cycle_id; `recoverDanglingWork ignores stranded tickets of another cycle`.
- [ ] **Step 2-4:** FAIL → implement → PASS (`npx vitest run src/orchestrator src/release web`). **Step 5: Commit** `refactor: scope cycle queries by cycle_id`

### Task 9: Close the parent when the cycle ends

**Files:**
- Modify: `src/orchestrator/graph.ts` (`releaseNode` L771, `finishNode` L462, `_runOrchestratorCycle` finally L906), `src/orchestrator/graph.test.ts`

**Interfaces:**
- Produces: `closeCycleEpic(cycleId: string, outcome: "completed" | "failed"): Promise<void>` in `src/orchestrator/close-epic.ts`: loads the cycle's `epicKey`; skips if null or `iteration_cycles.epic_closed_at` already set (**add `epicClosedAt` timestamptz column in Task 1's migration**); builds a comment (counts done/parked/flagged/open for the cycle, list of unresolved Jira keys, failed-step if outcome is failed); calls `tracker.closeEpic`; sets `epicClosedAt`; writes an audit log entry `epic.closed`. Called after `runReleaseAgent` in `releaseNode`, in `finishNode`, and in the `catch` path of `_runOrchestratorCycle` (failed cycles are closed per spec; a later successful resume re-opens is NOT attempted — note in comment, resume of a failed cycle transitions the Epic to "To Do" first via `tracker.transitionTicket(epicKey, "To Do")` and clears `epicClosedAt`, see Task 10).

- [ ] **Step 1: Tests:** `releaseNode closes epic with summary naming unresolved tickets`; `closeCycleEpic is idempotent (second call no Jira call)`; `failure path closes epic with outcome failed`; `Jira error in closeEpic does not fail the cycle (logged)`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Step 5: Commit** `feat(orchestrator): close parent epic at cycle end`

### Task 10: Record failures and resume

**Files:**
- Create: `src/orchestrator/resume.ts`, `src/orchestrator/resume.test.ts`
- Modify: `src/orchestrator/graph.ts` (node wrapper + `_runOrchestratorCycle`), `src/cli/index.ts` (new `resume` command)

**Interfaces:**
- Consumes: `classifyError`, `withRetry`, `closeCycleEpic`.
- Produces: `withNodeFailureRecording<S>(nodeName: string, cycleIdOf: (s: S) => string, fn: (s: S) => Promise<Partial<S>>)` — wraps every node: transient/rate-limited/bad-output errors retry via `withRetry` (3 attempts, exponential) before surfacing; on final failure writes `failedNode`, `errorCategory` (= `classified.kind`), `errorMessage` (redacted via `redactSecrets`, ≤ 500 chars), `errorRequestId`, `failedAt` to the cycle row, then rethrows. `canResume(cycle): { ok: true } | { ok: false; reason: string }` (refuses if no `failedNode` or `errorCategory === "permanent"` with reason naming the error). `resumeCycle(cycleId: string): Promise<void>` — validates with `canResume`, reopens the Epic if closed (`transitionTicket(epicKey,"To Do")`, clear `epicClosedAt`), clears failure columns, then runs the graph with `compiled.invoke(null, { configurable: { thread_id: cycleId }, recursionLimit: 100, callbacks: [...] })` inside the same cycle logger/pipeline context as `_runOrchestratorCycle` (extract the shared setup into a helper rather than duplicating). If the checkpoint is missing, fall back to a normal run for that `cycleId` (existing `recoverDanglingWork` handles stranded branches) and log it. CLI: `resume <cycleId>`.

- [ ] **Step 1: Tests:** `node failure writes failed_node/error_category/request id and rethrows`; `transient error retried then succeeds — no failure recorded`; `canResume refuses permanent (401) and cycles without failure`; `resumeCycle invokes graph with null input and same thread_id`; `resume clears failure columns and reopens a closed epic`; `missing checkpoint falls back to normal run`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Step 5: Commit** `feat(orchestrator): record failed step and resume from it`

### Task 10B: Database single-run guard

**Files:**
- Create: `src/lib/run-lock.ts`, `src/lib/run-lock.test.ts`
- Modify: `src/orchestrator/graph.ts` (`_runOrchestratorCycle`, `resumeCycle`), `src/cli/index.ts`, `web/app/api/workflow/start/route.ts`, `web/app/api/workflow/active/route.ts`, `web/lib/run-registry.ts`, Task 1's migration (`iteration_cycles.lock_acquired_at`)

**Interfaces:**
- Produces: `RUN_LOCK_KEY = 7311001` (constant bigint key); `acquireRunLock(cycleId: string): Promise<{ release(): Promise<void> } | null>` — checks out a dedicated `pg` client from a new `Pool`, runs `select pg_try_advisory_lock($1)`; returns `null` (client released) when not obtained, else keeps the client open until `release()` (`pg_advisory_unlock` + client release). `isRunLockHeld(): Promise<boolean>` — try-lock then immediate unlock on a throwaway client; `true` when the try-lock fails. A copy of `isRunLockHeld` lives in `web/lib/run-registry.ts` (web has its own `pg` pool; do not import across packages).
- Behaviour: `_runOrchestratorCycle` and `resumeCycle` call `acquireRunLock` before any work; `null` → throw `Error("Another cycle is running — only one cycle can run at a time.")` (categorized `config`-like: add `RunLockError` to `failure-category.ts` as category `busy`, never recorded as a cycle failure on the *blocked* cycle). Lock released in `finally`. Web `getActiveRun` reports `active: true` when `isRunLockHeld()`, `"stalled"` only when a lock file exists, the lock is free and the PID is dead. The web start route returns `409 already_running` when the lock is held; `.run/active.lock` remains as a spawn-window guard only. `findIncompleteCycle` (Task 10A) uses `!(await isRunLockHeld())` as its liveness check.

- [ ] **Step 1: Tests (integration-style with a fake `pg` module, or real DB if `DATABASE_URL` test db exists):** `second acquireRunLock returns null while first is held`; `lock free again after release()`; `lock freed when the holding client connection ends (simulate by end())`; `isRunLockHeld true/false accordingly and leaves the lock free afterwards`; `_runOrchestratorCycle throws RunLockError when lock is held and creates no iteration_cycles row`; `CLI orchestrate exits non-zero with the busy message`; `web start route 409 when isRunLockHeld`.
- [ ] **Step 2-4:** FAIL → implement → PASS. **Step 5: Commit** `feat: database advisory-lock guard for single-run`

### Task 10A: Continue incomplete cycles instead of duplicating

**Files:**
- Create: `src/orchestrator/incomplete-cycle.ts`, `src/orchestrator/incomplete-cycle.test.ts`
- Modify: `web/app/api/workflow/start/route.ts` (stalled branch ~L75-90), `src/cli/index.ts` (`orchestrate` command), `src/orchestrator/graph.ts` (`runOrchestratorCycle`)

**Interfaces:**
- Consumes: `canResume`, `resumeCycle` (Task 10), `closeCycleEpic` (Task 9).
- Produces: `findIncompleteCycle(): Promise<IterationCycleRow | null>` — latest `iteration_cycles` row with `endedAt IS NULL` and mode `full` whose process is not alive (caller passes liveness; web uses `getActiveRun`, CLI treats any non-ended row without an active lock as incomplete) **or** with `failedNode` set. `abandonCycle(cycleId: string): Promise<void>` — `closeCycleEpic(cycleId, "abandoned")` (extend Task 9's `outcome` to `"completed" | "failed" | "abandoned"`), sets `endedAt`, writes audit `cycle.abandoned`; tickets untouched. `runOrchestratorCycle(existingCycleId?, mode, opts?: { startFresh?: boolean })`: with no `existingCycleId` and `!startFresh`, if `findIncompleteCycle()` returns a cycle → `resumeCycle(thatId)`; with `startFresh` → `abandonCycle` then normal new cycle. CLI flag `--fresh`. Web start route: body `{ mode, startFresh?: boolean }`; stalled run is recorded as failed (`failedNode: "process_stalled"`, `errorCategory: "transient"`, `endedAt` left null) instead of `endedAt = now`, then continued (or abandoned if `startFresh`); response includes `{ continuedFromCycleId }` when continuing.

- [ ] **Step 1: Tests:** `new run with an incomplete cycle (5 tickets: 2 done, 3 open) continues that cycle id and creates no new Epic/tickets`; `triage in continued cycle with the same 3 open categories → createTicket not called, tickets merged`; `startFresh abandons old cycle (epic closed "abandoned", endedAt set, tickets untouched) and creates a new cycle`; `completed previous cycle → new cycle created normally`; `stalled run is recorded as failed with endedAt null, not ended`; `error mid-batch after 2 of 5 fixed → resume works only the 3 unresolved`.
- [ ] **Step 2-4:** FAIL → implement → PASS (`npx vitest run src/orchestrator web`). **Step 5: Commit** `feat(orchestrator): continue incomplete cycles instead of duplicating`

### Task 11: Web — show failure, Resume action

**Files:**
- Create: `web/app/api/workflow/[cycleId]/resume/route.ts`
- Modify: `web/lib/run-status.ts` (expose `failure: { node, category, message, requestId, failedAt } | null`), the run-status UI component that renders `CYCLE_FAILED` (find with `grep -rn "CYCLE_FAILED" web`), their tests

**Interfaces:**
- Produces: `POST /api/workflow/:cycleId/resume` → spawns the same detached process the `start` route uses, but with `resume <cycleId>`; returns `409` with `{ error: reason }` when `canResume` is not ok, `200 { cycleId }` otherwise. UI shows failed node + message and a **Resume** button only when `failure` is set and category isn't `permanent`.

- [ ] **Step 1: Tests:** `status includes failure details from the cycle row`; `resume route 409s on permanent error`; `resume route spawns resume command`.
- [ ] **Step 2-4:** FAIL → implement (mirror `start/route.ts` spawn pattern) → PASS. **Step 5: Commit** `feat(web): show failed step and resume action`

### Task 11A: Step and ticket-status tracking (data)

**Files:**
- Modify: `src/db/schema.ts`, `web/lib/schema.ts`, Task 1's migration (add `cycle_steps`, `ticket_status_history`; additive only)
- Create: `src/orchestrator/step-tracking.ts`, `src/orchestrator/step-tracking.test.ts`, `src/lib/ticket-status.ts`, `src/lib/ticket-status.test.ts`
- Modify: every direct `db.update(tickets).set({ status: ... })` in `graph.ts`, `triage-from-reports.ts`, `triage-agent.ts`, `deploy-agent.ts`, `developer-agent.ts`, `reviewer-agent.ts` (find with `grep -rn "set({ status" src`), `anthropic-tracing.ts`

**Interfaces:**
- Produces: `startStep(p: { cycleId: string; agent: AgentName; node: string; ticketId?: string; attempt?: number; branch?: string }): Promise<{ id: string; finish(r: { status: "success"|"failed"|"retried"|"skipped"; error?: ClassifiedError; model?: string; inputTokens?: number; outputTokens?: number }): Promise<void> }>` (best-effort: never throws, like `logAudit`; error messages redacted via `redactSecrets`, ≤ 500 chars); `setTicketStatus(ticketId: string, to: TicketStatus, actor: AgentName, note?: string): Promise<void>` — reads current status, updates `tickets.status` (and `cycleId` unchanged), inserts a `ticket_status_history` row. `withNodeFailureRecording` (Task 10) opens/closes a `cycle_steps` row per node attempt; `traceAnthropicMessagesCreate`/`traceAnthropicAgentSdkQuery` open a child step per Claude call with model, tokens and each retry attempt (`retried`).

- [ ] **Step 1: Tests:** `startStep/finish writes a row with timings and status`; `failed finish stores redacted error, category, request id`; `a DB error inside startStep does not throw`; `setTicketStatus writes history from→to with actor`; `node wrapper records one step per attempt (retried then success)`; `developer fix of a ticket creates a ticket-scoped step`.
- [ ] **Step 2-4:** FAIL → implement → PASS (`npx vitest run src`). **Step 5: Commit** `feat: record agent steps and ticket status history`

### Task 11B: History UI

**Files:**
- Create: `web/app/history/page.tsx`, `web/app/history/[cycleId]/page.tsx`, `web/app/api/history/route.ts`, `web/app/api/history/[cycleId]/route.ts`, `web/lib/history.ts` (+ `history.test.ts`), `web/components/history/cycle-swimlane.tsx`, `ticket-timeline.tsx`, `step-detail.tsx`
- Modify: `web/app/layout.tsx` or nav component (add "History" link)

**Interfaces:**
- Consumes: `cycle_steps`, `ticket_status_history`, `iteration_cycles` (web schema).
- Produces: `getCycleHistory(cycleId: string): Promise<{ cycle: CycleSummary; steps: StepRow[]; tickets: Array<{ ticket: TicketRow; transitions: TransitionRow[] }> }>` and `listCycles(limit = 50): Promise<CycleSummary[]>` (`CycleSummary` = id, mode, startedAt, endedAt, state `running|completed|failed|abandoned`, epicKey, ticket counts by status). API routes are thin wrappers (`GET /api/history`, `GET /api/history/:cycleId`). Components: agent-lane swimlane (one lane per agent, bars positioned by `started_at`/`ended_at`, red when failed, amber when retried), per-ticket status timeline (chips connected in time order with notes), step detail drawer (error category/message, request id, model, tokens, attempt). Resume button on failed steps (calls Task 11's route). Handles a running cycle (open-ended bars, auto-refresh every 5 s) and legacy cycles with no steps ("no step data recorded").

- [ ] **Step 1: Tests (vitest on `web/lib/history.ts`):** `listCycles derives state running/completed/failed/abandoned`; `getCycleHistory groups transitions per ticket in time order`; `continued cycle returns steps from before and after the failure in one list`; `cycle with no steps returns empty arrays, not an error`.
- [ ] **Step 2-4:** FAIL → implement → PASS; then run `cd web && npm run dev` and check `/history` and `/history/<cycleId>` render with a seeded or real cycle (report what you saw). **Step 5: Commit** `feat(web): cycle history and agent-step timeline`

### Task 12: Docs and full verification

**Files:** Modify `README.md` (cycle/ticket model, `resume` command, retry behaviour), `.env.example` only if new env vars were added (e.g. `CLAUDE_REQUEST_TIMEOUT_MS`, `CLAUDE_MAX_RETRIES`).

- [ ] **Step 1:** Run `npx vitest run` and `npx tsc -p tsconfig.json --noEmit`; both must be clean (report any pre-existing failures separately, with output).
- [ ] **Step 2:** Run `cd web && npx tsc --noEmit` and web tests if configured.
- [ ] **Step 3:** After the user applies the migration, do a dry check with `npm run triage:reports:dry` (no DB writes in dry-run) to confirm nothing throws.
- [ ] **Step 4: Commit** `docs: per-cycle tickets and resume`
