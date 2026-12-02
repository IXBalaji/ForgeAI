/**
 * LangGraph orchestrator — single-branch batch pipeline, direct-to-qa (no PR):
 *
 *   recoverDanglingWork → [in-progress tickets stranded by a crashed prior
 *     run, with a recoverable branch?]
 *       yes → pushBranch → reviewBranch → ... (rejoins the normal flow below
 *             at "review the entire branch")
 *       no  → scan → triage (verifies any "in_review" tickets from a prior
 *             merge against the fresh scan — see triage-from-reports.ts — and
 *             decides release vs. continue) → [tickets still unresolved?]
 *     yes → preProcessEmail → prepareBranch (one branch for all open tickets)
 *         → fixNext (developer fixes one ticket, commits) → [more tickets?]
 *             yes → fixNext (loop)
 *             no  → pushBranch → reviewBranch (reviews the whole branch diff:
 *                   scope guard, build/lint/test gate, adversarial review)
 *                   → [approved?]
 *                     yes → mergeBranch (git-merges the branch straight into
 *                           QA_BRANCH — no PR) → cleanup
 *                     no  → fixBranch (autofix — Fix Agent addresses build/
 *                           lint/test failures or blocking findings on the
 *                           same branch) → reviewBranch (retry, up to
 *                           MAX_REVIEW_RETRIES) → still failing → cleanup (+ alert)
 *   cleanup → scan (always re-verify against the freshly-deployed site — a
 *             merge alone never proves the live site is fixed)
 *     no  → release (all of this cycle's tickets are done/parked/flagged;
 *           release opens a PR from QA_BRANCH into main and emails the report)
 */
import "dotenv/config";
import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { db } from "../db/client.js";
import { tickets, issues, iterationCycles, fixAttempts, reportsGenerated } from "../db/schema.js";
import { eq, and, inArray, notInArray, isNull } from "drizzle-orm";
import { triageFromReports } from "../triage/triage-from-reports.js";
import { fixTicketOnBranch, fixBuildErrors, recordFixAttempts, type BatchFixResult } from "../development/developer-agent.js";
import { reviewBranch } from "../review/reviewer-agent.js";
import { deployBranch } from "../deploy/deploy-agent.js";
import { runReleaseAgent } from "../release/release-agent.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { getVcsProvider } from "../integrations/vcs/factory.js";
import { withSpan } from "../integrations/observability.js";
import { runAgentTrace } from "../observability/agent-tracing.js";
import { runIssueResolutionPipeline } from "../observability/anthropic-tracing.js";
import { runWithPipelineContext, setPipelineCycleNumber } from "../observability/pipeline-context.js";
import { SilentLangGraphTracer } from "../observability/silent-langgraph-tracer.js";
import { run } from "../lib/exec.js";
import { gitRepoMutex } from "../lib/mutex.js";
import { withRetry } from "../lib/retry.js";
import { assertTargetRepoConfigured, ensureFreshQaBase, assertRepoReadyForCycle } from "../lib/repo-config.js";
import { validateConfig } from "../lib/preflight.js";
import { runWithCycleLogger, logger } from "../lib/logger.js";
import { closeCycleEpic } from "./close-epic.js";
import { setTicketStatus, setTicketsStatus } from "../lib/ticket-status.js";
import { withNodeFailureRecording, recordCycleFailure, type NodeFailureOptions } from "./node-failure.js";
import { redactSecrets } from "../observability/sanitize.js";
import { categorizeCycleFailure, formatCycleFailedSentinel } from "./failure-category.js";
import { acquireRunLock, RunLockError, runLockBusyMessage, type RunLock } from "../lib/run-lock.js";
import { LABEL_PREFIX, LABEL_PREFIX_SLUG } from "../lib/config.js";
import { logAudit } from "../lib/audit-log.js";
import { notifyUnrecoverableError } from "../lib/notify.js";
import { sendEmail } from "../integrations/email.js";
import { renderPreProcessEmailHtml, renderPreProcessEmailText } from "../integrations/report-template.js";
import { join } from "node:path";
import path from "node:path";
import { existsSync } from "node:fs";

const MAX_CYCLES = 20;
const MAX_REVIEW_RETRIES = parseInt(process.env.MAX_REVIEW_RETRIES ?? "2", 10);
const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
const TARGET_REPO_PATH = process.env.TARGET_REPO_PATH ?? "";
const QA_BRANCH = process.env.GITHUB_QA_BRANCH ?? "qa";

const tracker = getTrackerProvider();
const vcs = getVcsProvider();

export type CycleMode = "scan" | "triage" | "full";

const CycleState = Annotation.Root({
  cycleId: Annotation<string>,
  cycleNumber: Annotation<number>,
  mode: Annotation<CycleMode>,
  epicKey: Annotation<string | null>,
  branch: Annotation<string | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  worktreeDir: Annotation<string | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  openTicketIds: Annotation<string[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  fixedTicketIds: Annotation<string[]>({
    reducer: (_prev, next) => next,
    default: () => [],
  }),
  currentTicketIndex: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  reviewVerdict: Annotation<"approved" | "rejected" | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  reviewComments: Annotation<string | null>({
    reducer: (_prev, next) => next,
    default: () => null,
  }),
  retryCount: Annotation<number>({
    reducer: (_prev, next) => next,
    default: () => 0,
  }),
  freshScan: Annotation<boolean>({
    reducer: (_prev, next) => next,
    default: () => true,
  }),
});

const DEPLOY_SETTLE_MS = parseInt(process.env.DEPLOY_SETTLE_MS ?? "150000", 10);

// ── Nodes ──────────────────────────────────────────────────────────────────

/**
 * Cold-start recovery: every fresh invocation starts a brand-new LangGraph
 * thread_id (see _runOrchestratorCycle), so if a previous process died mid-cycle
 * (crash, kill -9, container restart) after tickets were moved to "in_progress"
 * and a branch was created, that work is invisible to LangGraph's own
 * checkpoint resume — it belongs to a thread nobody will ever resume. Without
 * this node, prepareBranch only ever looks at status="open" tickets, so it
 * reports "no open tickets" and the orchestrator jumps straight to release,
 * leaving the dangling branch unreviewed and unmerged forever.
 *
 * This runs once at the very start of every invocation (before "scan") and
 * looks for tickets stuck in "in_progress"/"in_review" with a recoverable
 * branch. If found, it reconstructs the graph state needed to re-enter the
 * normal pushBranch → reviewBranch → mergeBranch pipeline for that branch —
 * unless the branch turns out to already be merged (crash happened between
 * merge and verification), in which case it skips straight to a verification
 * scan instead of merging a second time.
 */
export async function recoverDanglingWorkNode(state: typeof CycleState.State) {
  // Dangling-work recovery is a "full pipeline" concern — a scan-only or
  // triage-only run should never reach into another run's stranded fix
  // branch just because it happened to start while one was stuck.
  if (state.mode !== "full") return {};

  // "in_progress" = claimed by prepareBranch but the developer agent never
  // committed; "in_review" = committed (and possibly merged) but the process
  // died before the post-merge verification pass could confirm it. Both are stuck
  // mid-flight work from a crashed prior run.
  const allStuckTickets = await db.select().from(tickets).where(inArray(tickets.status, ["in_progress", "in_review"]));

  // Stranded-ticket policy: stuck tickets belong to the cycle that created
  // them. Only this run's cycle (the resume path reuses the same cycle id) is
  // recovered here; another cycle's stranded tickets — and legacy rows with no
  // cycle id — are left untouched and only logged, so resuming that cycle by
  // id stays the supported way to finish them.
  const stuckTickets = allStuckTickets.filter((t) => t.cycleId === state.cycleId);
  const strandedByCycle = new Map<string, number>();
  let legacyStranded = 0;
  for (const t of allStuckTickets) {
    if (t.cycleId === state.cycleId) continue;
    if (!t.cycleId) legacyStranded++;
    else strandedByCycle.set(t.cycleId, (strandedByCycle.get(t.cycleId) ?? 0) + 1);
  }
  for (const [otherCycleId, count] of strandedByCycle) {
    logger.warn(
      "orchestrate",
      `Leaving ${count} stranded in-progress/in-review ticket(s) of cycle ${otherCycleId} untouched — resume that cycle by id to finish them.`,
    );
  }
  if (legacyStranded > 0) {
    logger.warn(
      "orchestrate",
      `Leaving ${legacyStranded} stranded in-progress/in-review legacy ticket(s) with no cycle id untouched.`,
    );
  }

  if (stuckTickets.length === 0) return {};

  const ticketIds = stuckTickets.map((t) => t.id);
  const attempts = await db.select().from(fixAttempts).where(inArray(fixAttempts.ticketId, ticketIds));

  const latestByTicket = new Map<string, typeof fixAttempts.$inferSelect>();
  for (const a of attempts) {
    const cur = latestByTicket.get(a.ticketId);
    if (!cur || a.createdAt > cur.createdAt) latestByTicket.set(a.ticketId, a);
  }

  interface BranchGroup {
    ticketIds: string[];
    latestCreatedAt: Date;
  }
  const byBranch = new Map<string, BranchGroup>();
  for (const [ticketId, attempt] of latestByTicket) {
    if (!attempt.branch) continue;
    const group = byBranch.get(attempt.branch) ?? { ticketIds: [], latestCreatedAt: attempt.createdAt };
    group.ticketIds.push(ticketId);
    if (attempt.createdAt > group.latestCreatedAt) group.latestCreatedAt = attempt.createdAt;
    byBranch.set(attempt.branch, group);
  }

  // Tickets stuck in_progress with no fix-attempt row at all (crashed before
  // the first commit) have nothing to recover — send them back to the queue.
  const recoverableTicketIds = new Set([...byBranch.values()].flatMap((g) => g.ticketIds));
  const orphanTicketIds = ticketIds.filter((id) => !recoverableTicketIds.has(id));
  if (orphanTicketIds.length > 0) {
    logger.warn("orchestrate", `${orphanTicketIds.length} in-progress ticket(s) had no recoverable branch — resetting to open.`);
    await setTicketsStatus(orphanTicketIds, "open", "orchestrator", "no recoverable branch");
  }

  if (byBranch.size === 0) return {};

  // Only one batch can be actively resumed per invocation; if more than one
  // dangling branch exists (e.g. two separate crashes), resume the most
  // recently active one now — the next invocation of this node will pick up
  // the rest, since their tickets are still "in_progress" until then.
  const [branch, group] = [...byBranch.entries()].sort(
    (a, b) => b[1].latestCreatedAt.getTime() - a[1].latestCreatedAt.getTime(),
  )[0];

  logger.info(
    "orchestrate",
    `Found dangling in-progress work on branch "${branch}" (${group.ticketIds.length} ticket(s)) from a previous interrupted run — resuming review/merge instead of reporting "no open tickets".`,
  );

  assertTargetRepoConfigured();
  const worktreeDir = join(TARGET_REPO_PATH, "..", ".worktrees", branch.replace(/\//g, "-"));
  let recovered = existsSync(worktreeDir);

  if (!recovered) {
    const releaseLock = await gitRepoMutex.acquire();
    try {
      try {
        await run("git", ["worktree", "add", worktreeDir, branch], TARGET_REPO_PATH);
        recovered = true;
      } catch {
        // Local branch ref is gone too (e.g. worktree dir manually deleted) —
        // fall back to the pushed remote branch, since pushBranch already
        // pushed it before the process died.
        await run("git", ["fetch", "origin", branch], TARGET_REPO_PATH);
        await run("git", ["worktree", "add", "-b", branch, worktreeDir, `origin/${branch}`], TARGET_REPO_PATH);
        recovered = true;
      }
    } catch (err) {
      logger.warn(
        "orchestrate",
        `Could not recover branch "${branch}" from local refs or origin — resetting its ticket(s) to open.`,
        (err as Error).message?.slice(0, 200),
      );
    } finally {
      releaseLock();
    }
  }

  if (!recovered) {
    await setTicketsStatus(group.ticketIds, "open", "orchestrator", "dangling branch could not be recovered");
    return {};
  }

  // The recovered tickets are this cycle's own, so the epic is this cycle's
  // epic — taken from state or the cycle row (ensureEpic stores it there),
  // never from another cycle's tickets.
  const [cycleRow] = state.epicKey
    ? []
    : await db.select().from(iterationCycles).where(eq(iterationCycles.id, state.cycleId));
  const epicKey = state.epicKey ?? cycleRow?.epicKey ?? null;

  // A branch merged directly into QA (no PR) leaves no server-side "merged"
  // status to check, unlike the old PR-gated flow — so if the process died
  // between merge and the post-merge verification scan, the branch itself is
  // already an ancestor of QA_BRANCH. Detect that here to avoid merging it a
  // second time; route straight to a verification scan instead.
  let alreadyMerged = false;
  const mergeCheckLock = await gitRepoMutex.acquire();
  try {
    await run("git", ["fetch", "origin", QA_BRANCH], TARGET_REPO_PATH);
    await run("git", ["merge-base", "--is-ancestor", branch, `origin/${QA_BRANCH}`], TARGET_REPO_PATH);
    alreadyMerged = true;
  } catch {
    alreadyMerged = false;
  } finally {
    mergeCheckLock();
  }

  if (alreadyMerged) {
    logger.info("orchestrate", `Branch "${branch}" is already merged into ${QA_BRANCH} — skipping re-review/merge, going straight to verification.`);
    await removeWorktreeWithRetry(worktreeDir, null);
    await logAudit({
      cycleId: state.cycleId,
      action: "recovery.dangling_work_already_merged",
      actor: "orchestrator",
      entityType: "branch",
      entityId: branch,
      details: { ticketCount: group.ticketIds.length },
      status: "success",
    });
    return { epicKey, branch: null, worktreeDir: null, freshScan: false };
  }

  for (const t of stuckTickets) {
    if (group.ticketIds.includes(t.id) && t.jiraKey) {
      try {
        await tracker.comment(t.jiraKey, `Resuming an interrupted remediation run — recovered branch \`${branch}\` and continuing the review/merge process.`);
      } catch { /* best-effort */ }
    }
  }

  await logAudit({
    cycleId: state.cycleId,
    action: "recovery.dangling_work_resumed",
    actor: "orchestrator",
    entityType: "branch",
    entityId: branch,
    details: { ticketCount: group.ticketIds.length },
    status: "success",
  });

  return {
    epicKey,
    branch,
    worktreeDir,
    fixedTicketIds: group.ticketIds,
    openTicketIds: [],
    currentTicketIndex: 0,
    reviewVerdict: null,
    retryCount: 0,
    freshScan: false,
  };
}

function routeAfterRecovery(state: typeof CycleState.State) {
  if (state.branch) {
    logger.info("orchestrate", `Resuming pipeline on recovered branch ${state.branch} — skipping scan/triage for this pass.`);
    return "pushBranch";
  }
  return "scan";
}

// Scanning (Playwright/axe only, no model call) — not wrapped in runAgentTrace
// so LangSmith traces retain only nodes that invoke a model or the Claude API.
async function scanNode(state: typeof CycleState.State) {
  return withSpan("scan.playwright", async () => {
    if (state.cycleNumber > 0) {
      logger.info("orchestrate", `Waiting ${DEPLOY_SETTLE_MS / 1000}s for CI/CD to deploy merged changes...`);
      await new Promise((r) => setTimeout(r, DEPLOY_SETTLE_MS));
    }
    logger.info("orchestrate", "Running Playwright + axe scan via headless test:a11y...");
    try {
      await run("npx", ["playwright", "test", "--workers=1"], PROJECT_ROOT);
    } catch (err) {
      logger.warn("orchestrate", "Some Playwright tests may have failed — continuing with available reports.", (err as Error).message.slice(0, 300));
    }
    try {
      await run("node", ["src/scan/scripts/generate-a11y-report.mjs"], PROJECT_ROOT);
    } catch (err) {
      logger.warn("orchestrate", "Report generation had issues:", (err as Error).message.slice(0, 300));
    }
    logger.info("orchestrate", "Scan complete.");
    setPipelineCycleNumber(state.cycleNumber + 1);
    return { cycleNumber: state.cycleNumber + 1, freshScan: true };
  });
}

/** "scan" mode stops right after the report is generated — no ticket creation. */
export function routeAfterScan(state: typeof CycleState.State) {
  return state.mode === "scan" ? "finish" : "triage";
}

async function triageNode(state: typeof CycleState.State) {
  return runAgentTrace("triage", async () => {
    logger.info("orchestrate", "Running triage from reports...");
    const epicKey = state.epicKey ?? (await tracker.ensureEpic(state.cycleId));
    const result = await triageFromReports({ cycleId: state.cycleId, epicKey });
    logger.info("orchestrate", `Triage complete: ${result.dbSync.ticketsCreated} ticket(s) created, ${result.summary.totalViolationTypes} violation type(s).`);
    return { epicKey };
  });
}

/**
 * Decides release vs. continue-fixing after every triage pass — including
 * the post-merge verification pass, since triageFromReports has just
 * confirmed (via per-ticket fingerprint matching) which "in_review" tickets
 * are genuinely done vs. still failing. A merge alone never ends a cycle;
 * only an all-resolved check right here does.
 */
export async function routeAfterTriage(state: typeof CycleState.State) {
  // "triage" mode always stops right after tickets are created — never falls
  // through to release, even in the edge case where this triage pass found
  // zero *new* violations and every ticket happens to already be "done" from
  // an earlier full-mode run (which would otherwise look "all resolved").
  if (state.mode === "triage") {
    return "preProcessEmail";
  }
  if (state.cycleNumber >= MAX_CYCLES) {
    logger.info("orchestrate", `Max cycles reached — moving to release.`);
    return "release";
  }
  const unresolved = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.cycleId, state.cycleId), notInArray(tickets.status, ["done", "parked", "flagged"])));

  if (unresolved.length === 0) {
    logger.info("orchestrate", `All ticket(s) for cycle ${state.cycleId} are resolved (done/parked/flagged) — releasing.`);
    return "release";
  }
  logger.info("orchestrate", `${unresolved.length} ticket(s) still unresolved — continuing to fix.`);
  return "preProcessEmail";
}

const A11Y_REPORT_PATH = join(PROJECT_ROOT, "a11y-reports", "index.html");

// Sends the pre-process notification once per cycle (idempotent via
// reportsGenerated) — no model call, not wrapped in runAgentTrace.
async function preProcessEmailNode(state: typeof CycleState.State) {
  try {
    const [already] = await db
      .select()
      .from(reportsGenerated)
      .where(and(eq(reportsGenerated.cycleId, state.cycleId), eq(reportsGenerated.type, "pre_process_email")));
    if (already) {
      logger.info("orchestrate", `Pre-process email already sent for cycle ${state.cycleId} — skipping.`);
      return {};
    }

    const openTickets = await db
      .select()
      .from(tickets)
      .where(and(eq(tickets.status, "open"), eq(tickets.cycleId, state.cycleId)));

    const ticketIssueIds = openTickets.flatMap((t) => (t.issueIds as string[] | null) ?? []);
    const relatedIssues = ticketIssueIds.length > 0
      ? await db.select().from(issues).where(inArray(issues.id, ticketIssueIds))
      : [];
    const severityCounts: Record<string, number> = {};
    for (const i of relatedIssues) {
      severityCounts[i.severity] = (severityCounts[i.severity] ?? 0) + 1;
    }

    const data = {
      projectLabel: LABEL_PREFIX,
      cycleId: state.cycleId,
      generatedAt: new Date(),
      totalIssues: relatedIssues.length,
      severityCounts,
      tickets: openTickets.map((t) => ({ jiraKey: t.jiraKey, id: t.id, category: t.category })),
      plannedBranch: null,
    };

    const attachments = existsSync(A11Y_REPORT_PATH) ? [{ filename: "a11y-report.html", path: A11Y_REPORT_PATH }] : undefined;

    await sendEmail(
      `[${LABEL_PREFIX}] Cycle ${state.cycleId} — pre-process report`,
      renderPreProcessEmailText(data),
      renderPreProcessEmailHtml(data),
      attachments,
    );

    await db
      .insert(reportsGenerated)
      .values({ cycleId: state.cycleId, type: "pre_process_email", filePath: null })
      .onConflictDoNothing({ target: [reportsGenerated.cycleId, reportsGenerated.type] });

    await logAudit({
      cycleId: state.cycleId,
      action: "email.pre_process_sent",
      actor: "orchestrator",
      details: { totalIssues: relatedIssues.length, ticketCount: openTickets.length },
      status: "success",
    });
  } catch (err) {
    logger.warn("orchestrate", `Pre-process email failed for cycle ${state.cycleId} — continuing.`, (err as Error).message?.slice(0, 300));
    await logAudit({
      cycleId: state.cycleId,
      action: "email.pre_process_failed",
      actor: "orchestrator",
      details: { error: (err as Error).message?.slice(0, 300) },
      status: "failure",
    });
  }
  return {};
}

/** "triage" mode stops right after the pre-process email — no fixing is attempted. */
export function routeAfterPreProcessEmail(state: typeof CycleState.State) {
  return state.mode === "full" ? "prepareBranch" : "finish";
}

// Terminal node for "scan" and "triage" modes — releaseNode sets endedAt for
// "full" runs, but scan/triage runs never reach it, so this is what closes
// out the iteration_cycles row for them (without it, the run would look
// perpetually "in progress" to the web dashboard once the process exits).
export async function finishNode(state: typeof CycleState.State) {
  logger.info("orchestrate", `"${state.mode}" run complete for cycle ${state.cycleId}.`);
  await db.update(iterationCycles).set({ endedAt: new Date() }).where(eq(iterationCycles.id, state.cycleId));
  await closeCycleEpic(state.cycleId, "completed");
  return {};
}

// Git/DB setup only, no model call — not wrapped in runAgentTrace.
export async function prepareBranchNode(state: typeof CycleState.State) {
  const repoPath = assertTargetRepoConfigured();

  const openTickets = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.status, "open"), eq(tickets.cycleId, state.cycleId)));

  if (openTickets.length === 0) {
    logger.info("orchestrate", `No open tickets found.`);
    return { openTicketIds: [], fixedTicketIds: [], currentTicketIndex: 0, branch: null, worktreeDir: null };
  }

  const ticketIds = openTickets.map((t) => t.id);
  const jiraKeys = openTickets.map((t) => t.jiraKey).filter(Boolean);
  const branchLabel = jiraKeys.length > 0 ? jiraKeys.join("-") : ticketIds[0].slice(0, 8);
  const branch = `${LABEL_PREFIX_SLUG}/batch-${branchLabel}-${Date.now()}`;
  const worktreeDir = join(TARGET_REPO_PATH, "..", ".worktrees", branch.replace(/\//g, "-"));

  const releaseLock = await gitRepoMutex.acquire();
  try {
    await ensureFreshQaBase(repoPath);
    const startPoint = `origin/${QA_BRANCH}`;
    try {
      await run("git", ["worktree", "add", "-b", branch, worktreeDir, startPoint], TARGET_REPO_PATH);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes("already exists")) {
        try { await run("git", ["worktree", "remove", worktreeDir, "--force"], TARGET_REPO_PATH); } catch {}
        try { await run("git", ["branch", "-D", branch], TARGET_REPO_PATH); } catch {}
        await run("git", ["worktree", "add", "-b", branch, worktreeDir, startPoint], TARGET_REPO_PATH);
      } else {
        throw err;
      }
    }
  } finally {
    releaseLock();
  }

  logger.info("orchestrate", `Created branch ${branch} for ${openTickets.length} ticket(s): ${jiraKeys.join(", ") || ticketIds.map((id) => id.slice(0, 8)).join(", ")}`);
  for (const t of openTickets) {
    const issueCount = (t.issueIds as string[] | null)?.length ?? 0;
    logger.info("orchestrate", `  ${t.jiraKey ?? t.id.slice(0, 8)} — category: "${t.category}", linked issues: ${issueCount}`);
  }

  await setTicketsStatus(ticketIds, "in_progress", "orchestrator", "branch prepared");
  for (const t of openTickets) {
    if (t.jiraKey) {
      try {
        await tracker.transitionTicket(t.jiraKey, "In Progress");
      } catch (err) {
        logger.warn("orchestrate", `Failed to transition ${t.jiraKey} to In Progress:`, (err as Error).message?.slice(0, 200));
      }
    }
  }

  return { openTicketIds: ticketIds, fixedTicketIds: [], currentTicketIndex: 0, branch, worktreeDir };
}

function routeAfterPrepareBranch(state: typeof CycleState.State) {
  if (state.openTicketIds.length === 0) {
    if (state.freshScan) {
      logger.info("orchestrate", `No open tickets after fresh scan — moving to release.`);
      return "release";
    }
    logger.info("orchestrate", `All tickets processed — rescanning for new issues.`);
    return "scan";
  }
  return "fixNext";
}

export async function fixNextNode(state: typeof CycleState.State) {
  const ticketId = state.openTicketIds[state.currentTicketIndex];
  const total = state.openTicketIds.length;
  const current = state.currentTicketIndex + 1;

  return runAgentTrace("developer", async () => {
    logger.info("orchestrate", `Fixing ticket ${current}/${total}: ${ticketId.slice(0, 8)}...`);

    let result: BatchFixResult;
    try {
      result = await fixTicketOnBranch(ticketId, state.worktreeDir!);
    } catch (err) {
      logger.error("orchestrate", `✗ ticket ${ticketId.slice(0, 8)} threw an error — skipping.`, (err as Error).message?.slice(0, 300));
      await setTicketStatus(ticketId, "open", "developer", "fix threw an error");
      try {
        const [ticket] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
        if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do");
      } catch { /* best-effort Jira rollback */ }
      return { currentTicketIndex: state.currentTicketIndex + 1 };
    }

    const newFixed = result.commitSha
      ? [...state.fixedTicketIds, ticketId]
      : state.fixedTicketIds;

    if (result.commitSha) {
      logger.info("orchestrate", `✓ ${result.jiraKey ?? ticketId.slice(0, 8)} committed: ${result.commitSha.slice(0, 7)}`);
    } else {
      logger.warn("orchestrate", `✗ ${result.jiraKey ?? ticketId.slice(0, 8)} — no changes produced.`);
    }

    return { fixedTicketIds: newFixed, currentTicketIndex: state.currentTicketIndex + 1 };
  });
}

function routeAfterFix(state: typeof CycleState.State) {
  if (state.currentTicketIndex < state.openTicketIds.length) {
    return "fixNext";
  }
  if (state.fixedTicketIds.length === 0) {
    logger.info("orchestrate", `No tickets produced commits — skipping review.`);
    return "cleanup";
  }
  return "pushBranch";
}

const PUSH_MAX_RETRIES = 3;
const PUSH_RETRY_DELAY_MS = 3000;

// Shared push-with-retry helper — backs both pushBranchNode and fixPRNode's
// re-push after a Fix Agent commit. Serializes on gitRepoMutex per attempt
// since git holds a repo-level lock.
async function pushBranchWithRetry(worktreeDir: string, branch: string, label: string): Promise<void> {
  const authRemote = vcs.authenticatedRemoteUrl();
  await withRetry(
    async () => {
      const releaseLock = await gitRepoMutex.acquire();
      try {
        if (authRemote) {
          await run("git", ["remote", "set-url", "origin", authRemote], worktreeDir);
        }
        await run("git", ["-c", "credential.helper=", "push", "-u", "origin", branch], worktreeDir);
      } finally {
        releaseLock();
      }
    },
    { retries: PUSH_MAX_RETRIES, delayMs: PUSH_RETRY_DELAY_MS, label, isRetryable: () => true },
  );
}

// git push only, no model call — not wrapped in runAgentTrace.
async function pushBranchNode(state: typeof CycleState.State) {
  await pushBranchWithRetry(state.worktreeDir!, state.branch!, `push branch ${state.branch}`);
  logger.info("orchestrate", `Pushed branch ${state.branch} with ${state.fixedTicketIds.length} fix commit(s).`);
  return {};
}

async function reviewBranchNode(state: typeof CycleState.State) {
  return runAgentTrace("reviewer", async () => {
    logger.info("orchestrate", `Reviewing branch ${state.branch} (${state.fixedTicketIds.length} ticket(s))...`);
    const result = await reviewBranch(state.worktreeDir!, state.fixedTicketIds, null, state.cycleId);
    logger.info("orchestrate", `Reviewer verdict: ${result.verdict}${result.scopeGuardFlagged ? " (scope-flagged)" : ""} (${result.blockingFindingsCount} blocking finding(s))`);
    return { reviewVerdict: result.verdict, reviewComments: result.comments };
  });
}

function routeAfterReviewBranch(state: typeof CycleState.State) {
  if (state.reviewVerdict === "approved") {
    return "mergeBranch";
  }
  if (state.retryCount < MAX_REVIEW_RETRIES) {
    logger.info("orchestrate", `Review rejected (attempt ${state.retryCount + 1}/${MAX_REVIEW_RETRIES}) — running autofix.`);
    return "fixBranch";
  }
  logger.info("orchestrate", `Review rejected after ${MAX_REVIEW_RETRIES} retries — giving up.`);
  return "cleanup";
}

// Autofix — addresses build/lint/test failures or blocking review findings
// on the same branch, then re-review. No PR to update, just re-push.
async function fixBranchNode(state: typeof CycleState.State) {
  return runAgentTrace("developer", async () => {
    logger.info("orchestrate", `Fix Agent addressing review feedback (retry ${state.retryCount + 1}/${MAX_REVIEW_RETRIES})...`);

    let commitSha: string | null = null;
    try {
      commitSha = await fixBuildErrors(state.worktreeDir!, state.reviewComments ?? "Build failed");
    } catch (err) {
      logger.error("orchestrate", `Fix Agent failed:`, (err as Error).message?.slice(0, 300));
      return { retryCount: state.retryCount + 1 };
    }

    if (commitSha) {
      logger.info("orchestrate", `Fix Agent committed: ${commitSha.slice(0, 7)} — re-pushing to the same branch...`);
      // Record a new attempt per ticket for this commit — without this,
      // deploy-agent's independent fix_attempts/review_results re-check would
      // keep finding the earlier rejected attempt as "latest" after a retry.
      await recordFixAttempts(state.fixedTicketIds, state.branch!, commitSha);
      try {
        await pushBranchWithRetry(state.worktreeDir!, state.branch!, `fixBranch re-push ${state.branch}`);
      } catch (err) {
        logger.error("orchestrate", `Fix Agent push failed:`, (err as Error).message?.slice(0, 300));
      }
    } else {
      logger.warn("orchestrate", `Fix Agent made no changes.`);
    }

    return { retryCount: state.retryCount + 1 };
  });
}

async function mergeBranchNode(state: typeof CycleState.State) {
  return runAgentTrace("deploy", async () => {
    logger.info("orchestrate", `Merging branch ${state.branch} into ${QA_BRANCH}...`);
    try {
      const result = await deployBranch(state.branch!, state.fixedTicketIds, state.cycleId);
      if (result.status === "succeeded") {
        logger.info("orchestrate", `Merge complete — ${result.ticketsDeployed} ticket(s) merged, awaiting verification.`);
      } else {
        logger.warn("orchestrate", `Merge ${result.status}${result.blockReason ? `: ${result.blockReason}` : ""}.`);
        if (result.status === "failed") {
          await notifyUnrecoverableError({
            cycleId: state.cycleId,
            stage: "mergeBranch",
            action: "merge_failed",
            error: new Error(result.blockReason ?? "Merge failed after retries/conflict resolution."),
            details: { branch: state.branch },
          });
        }
      }
    } catch (err) {
      logger.error("orchestrate", `Merge failed for branch ${state.branch}:`, (err as Error).message?.slice(0, 300));
      for (const ticketId of state.fixedTicketIds) {
        await setTicketStatus(ticketId, "open", "deploy", "merge failed");
      }
      await notifyUnrecoverableError({
        cycleId: state.cycleId,
        stage: "mergeBranch",
        action: "merge_threw",
        error: err,
        details: { branch: state.branch },
      });
    }
    return { freshScan: false };
  });
}

const WORKTREE_REMOVE_RETRIES = 3;
const WORKTREE_RETRY_DELAY_MS = 2000;

async function removeWorktreeWithRetry(worktreeDir: string, branch: string | null) {
  for (let attempt = 1; attempt <= WORKTREE_REMOVE_RETRIES; attempt++) {
    const releaseLock = await gitRepoMutex.acquire();
    try {
      await run("git", ["worktree", "remove", "--force", worktreeDir], TARGET_REPO_PATH);
      logger.info("orchestrate", `Removed worktree at ${worktreeDir}.`);
      if (branch) {
        try {
          await run("git", ["branch", "-D", branch], TARGET_REPO_PATH);
        } catch { /* branch may already be gone */ }
      }
      return;
    } catch (err) {
      if (attempt < WORKTREE_REMOVE_RETRIES) {
        logger.warn("orchestrate", `Worktree removal attempt ${attempt}/${WORKTREE_REMOVE_RETRIES} failed, retrying in ${WORKTREE_RETRY_DELAY_MS / 1000}s...`, (err as Error).message?.slice(0, 200));
      } else {
        logger.error("orchestrate", `Could not remove worktree at ${worktreeDir} after ${WORKTREE_REMOVE_RETRIES} attempts.`);
      }
    } finally {
      releaseLock();
    }
    await new Promise((r) => setTimeout(r, WORKTREE_RETRY_DELAY_MS));
  }
}

// Worktree/DB cleanup only, no model call — not wrapped in runAgentTrace.
export async function cleanupNode(state: typeof CycleState.State) {
  // Review-retry budget exhausted — this is the give-up path, not the
  // routine "no commits produced" early exit. Alert so a human can pick up
  // the still-pushed branch rather than losing the work.
  if (state.reviewVerdict === "rejected" && state.retryCount >= MAX_REVIEW_RETRIES) {
    await notifyUnrecoverableError({
      cycleId: state.cycleId,
      stage: "reviewBranch",
      action: "review_retries_exhausted",
      error: new Error(`Branch ${state.branch} still rejected after ${MAX_REVIEW_RETRIES} review/fix cycles.`),
      details: { branch: state.branch },
    });
  }

  if (state.worktreeDir) {
    await removeWorktreeWithRetry(state.worktreeDir, state.branch);
  }

  // Reset unfixed tickets back to open
  if (state.reviewVerdict === "rejected") {
    for (const ticketId of state.fixedTicketIds) {
      await setTicketStatus(ticketId, "open", "orchestrator", "review rejected");
    }
  }

  // Reset any tickets still stuck in in_progress (e.g. agent crashed mid-fix)
  if (state.openTicketIds.length > 0) {
    const stuck = await db
      .select()
      .from(tickets)
      .where(and(eq(tickets.status, "in_progress"), inArray(tickets.id, state.openTicketIds)));
    await setTicketsStatus(stuck.map((t) => t.id), "open", "orchestrator", "ticket left in progress at cleanup");
  }

  return { branch: null, worktreeDir: null, openTicketIds: [], fixedTicketIds: [], currentTicketIndex: 0 };
}

export async function releaseNode(state: typeof CycleState.State) {
  return runAgentTrace("release", async () => {
    logger.info("orchestrate", `Running release for cycle ${state.cycleId}...`);
    await db.update(iterationCycles).set({ endedAt: new Date() }).where(eq(iterationCycles.id, state.cycleId));
    await runReleaseAgent(state.cycleId);
    await closeCycleEpic(state.cycleId, "completed");
    logger.info("orchestrate", `Release complete.`);
    return {};
  });
}

// ── Graph ──────────────────────────────────────────────────────────────────

type State = typeof CycleState.State;

/**
 * Every node records its failure on the cycle row (so the cycle can be resumed
 * from that step). Retrying in the wrapper is on by default; NO_RERUN nodes are
 * not re-run by the wrapper because a second run is not safe or is already
 * bounded: fixNext/fixBranch commit agent work, mergeBranch merges into QA,
 * release opens the PR and sends the report, pushBranch retries internally.
 */
const NO_RERUN = { retry: false } as const;
function node(name: string, fn: (s: State) => Promise<Partial<State>>, opts?: NodeFailureOptions) {
  return withNodeFailureRecording<State>(name, (s) => s.cycleId, fn, opts);
}

export function buildGraph() {
  const graph = new StateGraph(CycleState)
    .addNode("recoverDanglingWork", node("recoverDanglingWork", recoverDanglingWorkNode))
    .addNode("scan", node("scan", scanNode))
    .addNode("triage", node("triage", triageNode))
    .addNode("preProcessEmail", node("preProcessEmail", preProcessEmailNode))
    .addNode("prepareBranch", node("prepareBranch", prepareBranchNode))
    .addNode("fixNext", node("fixNext", fixNextNode, { ...NO_RERUN, ticketIdOf: (s: State) => s.openTicketIds[s.currentTicketIndex] }))
    .addNode("pushBranch", node("pushBranch", pushBranchNode, NO_RERUN))
    .addNode("reviewBranch", node("reviewBranch", reviewBranchNode))
    .addNode("fixBranch", node("fixBranch", fixBranchNode, NO_RERUN))
    .addNode("mergeBranch", node("mergeBranch", mergeBranchNode, NO_RERUN))
    .addNode("cleanup", node("cleanup", cleanupNode))
    .addNode("finish", node("finish", finishNode))
    .addNode("release", node("release", releaseNode, NO_RERUN))
    .addEdge(START, "recoverDanglingWork")
    .addConditionalEdges("recoverDanglingWork", routeAfterRecovery, ["pushBranch", "scan"])
    .addConditionalEdges("scan", routeAfterScan, ["triage", "finish"])
    .addConditionalEdges("triage", routeAfterTriage, ["preProcessEmail", "release"])
    .addConditionalEdges("preProcessEmail", routeAfterPreProcessEmail, ["prepareBranch", "finish"])
    .addConditionalEdges("prepareBranch", routeAfterPrepareBranch, ["fixNext", "release", "scan"])
    .addConditionalEdges("fixNext", routeAfterFix, ["fixNext", "pushBranch", "cleanup"])
    .addEdge("pushBranch", "reviewBranch")
    .addConditionalEdges("reviewBranch", routeAfterReviewBranch, ["mergeBranch", "fixBranch", "cleanup"])
    .addEdge("fixBranch", "reviewBranch")
    .addEdge("mergeBranch", "cleanup")
    // Always re-verify against the freshly-deployed site — a ticket only
    // ever leaves "in_review" via the verification pass inside triageNode,
    // so there's no shortcut to "release" from here anymore.
    .addEdge("cleanup", "scan")
    .addEdge("finish", END)
    .addEdge("release", END);

  return graph;
}

/**
 * Failure-path epic close. Must never mask the original error, so everything
 * (including the reason sanitizing) is guarded.
 */
export async function closeEpicOnFailure(cycleId: string, err: unknown, failedNode?: string | null): Promise<void> {
  try {
    const reason = redactSecrets(categorizeCycleFailure(err).reason).slice(0, 300);
    await closeCycleEpic(cycleId, "failed", failedNode ? { reason, failedNode } : { reason });
  } catch (closeErr) {
    logger.warn("orchestrate", `Could not close epic for failed cycle ${cycleId}: ${(closeErr as Error)?.message ?? closeErr}`);
  }
}

const FAILURE_COLUMNS_CLEARED = {
  failedNode: null,
  errorCategory: null,
  errorMessage: null,
  errorRequestId: null,
  failedAt: null,
};

/**
 * Makes sure a failed run leaves a failed step on the row (so the cycle never
 * looks "completed" and stays resumable) and returns it. If no node recorded a
 * failure during this run (setup error, router/checkpoint/recursion error, or
 * a resume that failed before its graph ran), records `fallbackStep` with the
 * classified error. Best-effort: never throws.
 */
async function ensureFailureRecorded(cycleId: string, runStartedAt: Date, fallbackStep: string, err: unknown): Promise<string> {
  try {
    const [row] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
    if (row?.failedNode && row.failedAt && row.failedAt.getTime() >= runStartedAt.getTime()) return row.failedNode;
  } catch {
    /* fall through and record */
  }
  await recordCycleFailure(cycleId, fallbackStep, err);
  return fallbackStep;
}

/** Thrown when a resume is refused after inspecting the checkpoint — the cycle did not fail. */
export class ResumeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeRefusedError";
  }
}

export interface RunOrchestratorOptions {
  /** Abandon an incomplete previous cycle and start a new one (instead of continuing it). */
  startFresh?: boolean;
  /** Continue an incomplete cycle despite a permanent error (the cause has been fixed). */
  force?: boolean;
  /** Test seam: supplies the compiled graph. */
  compileGraph?: () => Promise<CompiledCycleGraph>;
}

export async function runOrchestratorCycle(
  existingCycleId?: string,
  mode: CycleMode = "full",
  opts: RunOrchestratorOptions = {},
): Promise<void> {
  return _runOrchestratorCycle(existingCycleId, mode, opts);
}

async function _runOrchestratorCycle(existingCycleId: string | undefined, mode: CycleMode, opts: RunOrchestratorOptions) {
  // Single-run guard first: a blocked start must not create (or touch) a cycle
  // row — and two starters can never both inspect cycles and decide.
  const lock = await takeRunLock(existingCycleId ?? "(new cycle)");
  try {
    // Incomplete cycles are continued, not duplicated. A caller-supplied row
    // (web start route) means the caller already decided — unless it asked to
    // start fresh, in which case the incomplete cycle is abandoned here.
    if (mode === "full" && (!existingCycleId || opts.startFresh)) {
      const { findIncompleteCycle, continueIncompleteCycle, abandonCycle } = await import("./incomplete-cycle.js");
      const incomplete = await findIncompleteCycle({ excludeCycleId: existingCycleId });
      if (incomplete && !opts.startFresh) {
        await continueIncompleteCycle(incomplete, { force: opts.force, compileGraph: opts.compileGraph });
        return;
      }
      if (incomplete) await abandonCycle(incomplete.id);
    }

    // When a caller (e.g. the web app's start API route) has already inserted
    // the iteration_cycles row so it can hand back the run id synchronously,
    // reuse that row instead of creating a second one. That row's own "mode"
    // column (set at insert time) is the source of truth for what was
    // actually requested — the "mode" argument here only matters when this
    // call creates its own fresh row (standalone CLI usage).
    const cycle = existingCycleId
      ? (await db.select().from(iterationCycles).where(eq(iterationCycles.id, existingCycleId)))[0]
      : (
          await db
            .insert(iterationCycles)
            .values({ cycleNumber: 0, openIssueCount: 0, mode })
            .returning()
        )[0];

    if (!cycle) {
      throw new Error(`No iteration_cycles row found for id ${existingCycleId}`);
    }

    await executeCycleRun(cycle.id, (cycle.mode as CycleMode | undefined) ?? mode, {
      runLockHeld: true,
      compileGraph: opts.compileGraph,
    });
  } finally {
    await lock.release();
  }
}

/**
 * Takes the single-run advisory lock or throws RunLockError. Callers take it
 * before any DB mutation, so a blocked run records no failure on any cycle row
 * and closes no Epic.
 */
export async function takeRunLock(label: string): Promise<RunLock> {
  const lock = await acquireRunLock(label);
  if (!lock) {
    const err = new RunLockError(runLockBusyMessage(await findLockHolderCycleId()));
    logger.error("orchestrate", `${err.message} (refused: cycle ${label})`);
    throw err;
  }
  return lock;
}

/**
 * Best-effort id of the cycle holding the run lock: the open cycle that most
 * recently stamped lock_acquired_at. Null when unknown.
 */
async function findLockHolderCycleId(): Promise<string | null> {
  try {
    const open = await db.select().from(iterationCycles).where(isNull(iterationCycles.endedAt));
    const holder = open
      .filter((r) => r.lockAcquiredAt)
      .sort((a, b) => b.lockAcquiredAt!.getTime() - a.lockAcquiredAt!.getTime())[0];
    return holder?.id ?? null;
  } catch {
    return null;
  }
}

/** Informational: when this cycle's run took the single-run lock. Best-effort. */
async function stampLockAcquired(cycleId: string): Promise<void> {
  try {
    await db.update(iterationCycles).set({ lockAcquiredAt: new Date() }).where(eq(iterationCycles.id, cycleId));
  } catch (err) {
    logger.warn("orchestrate", `Could not record lock_acquired_at for cycle ${cycleId}: ${(err as Error)?.message ?? err}`);
  }
}

/** Minimal surface of the compiled graph used by executeCycleRun. */
export interface CompiledCycleGraph {
  invoke(input: unknown, config: Record<string, unknown>): Promise<unknown>;
  getState(config: { configurable: { thread_id: string } }): Promise<{ values?: Record<string, unknown>; next: readonly string[] }>;
}

export interface CycleRunOptions {
  /** Continue the cycle's checkpointed thread from the step that failed. */
  resume?: {
    failedNode: string | null;
    /** Runs once the checkpoint check decided the cycle runs again (reopen epic, clear failure columns). */
    beforeRun?: () => Promise<void>;
  };
  /** Test seam: supplies the compiled graph instead of PostgresSaver + buildGraph(). */
  compileGraph?: () => Promise<CompiledCycleGraph>;
  /** The caller already holds the single-run lock (and releases it). Otherwise executeCycleRun takes it. */
  runLockHeld?: boolean;
}

function initialCycleState(cycleId: string, mode: CycleMode) {
  return {
    cycleId,
    cycleNumber: 0,
    mode,
    epicKey: null,
    branch: null,
    worktreeDir: null,
    openTicketIds: [],
    fixedTicketIds: [],
    currentTicketIndex: 0,
    reviewVerdict: null,
    reviewComments: null,
    retryCount: 0,
    freshScan: true,
  };
}

async function compileWithCheckpointer(): Promise<CompiledCycleGraph> {
  const checkpointer = PostgresSaver.fromConnString(process.env.DATABASE_URL!);
  await checkpointer.setup();
  return buildGraph().compile({ checkpointer }) as unknown as CompiledCycleGraph;
}

/**
 * Decides how a resume enters the graph. `null` continues the checkpointed
 * thread; the fresh initial state restarts the same cycle (no checkpoint, or
 * the checkpointed worktree is gone — recoverDanglingWork then re-derives
 * stranded branch work from fix_attempts). A thread that already finished is
 * refused (ResumeRefusedError).
 */
async function resumeInput(compiled: CompiledCycleGraph, cycleId: string, cycleMode: CycleMode, failedNode: string | null) {
  const fresh = initialCycleState(cycleId, cycleMode);
  const snapshot = await compiled.getState({ configurable: { thread_id: cycleId } });
  const values = snapshot?.values ?? {};
  const next = snapshot?.next ?? [];
  if (Object.keys(values).length === 0) {
    logger.warn(
      "orchestrate",
      `No checkpoint to resume for cycle ${cycleId} (failed step ${failedNode ?? "unknown"}) — falling back to a normal run of the same cycle; stranded branch work is recovered by recoverDanglingWork.`,
    );
    return fresh;
  }
  if (next.length === 0) {
    throw new ResumeRefusedError(`Cannot resume cycle ${cycleId}: this cycle's graph already finished — there is nothing to resume.`);
  }
  const worktreeDir = typeof values.worktreeDir === "string" ? values.worktreeDir : null;
  if (worktreeDir && !existsSync(worktreeDir)) {
    logger.warn(
      "orchestrate",
      `Checkpointed worktree ${worktreeDir} of cycle ${cycleId} no longer exists — falling back to a normal run of the same cycle; recoverDanglingWork re-derives the branch work.`,
    );
    return fresh;
  }
  logger.info("orchestrate", `Resuming cycle ${cycleId} from failed step ${failedNode ?? next.join(", ")} (checkpoint next: ${next.join(", ")}).`);
  return null;
}

/**
 * Shared run setup for starting and resuming a cycle: cycle logger, config
 * check, observability, checkpointer, pipeline context, and the failure path
 * (sentinel, failed-step record, epic close naming the failed step, endedAt).
 */
export async function executeCycleRun(cycleId: string, cycleMode: CycleMode, opts: CycleRunOptions = {}): Promise<void> {
  // Taken before the failure-recording try below: a blocked run must not
  // record a failure, stamp endedAt or close an Epic.
  const lock = opts.runLockHeld ? null : await takeRunLock(cycleId);
  try {
    await stampLockAcquired(cycleId);
    await runCycleLocked(cycleId, cycleMode, opts);
  } finally {
    await lock?.release();
  }
}

async function runCycleLocked(cycleId: string, cycleMode: CycleMode, opts: CycleRunOptions): Promise<void> {
  await runWithCycleLogger(cycleId, async () => {
    const runStartedAt = new Date();
    let phase: "setup" | "graph" = "setup";
    try {
      if (!opts.resume) {
        // A normal run starts the failure record afresh — stale columns would
        // otherwise let a later "resume" re-run a finished cycle.
        await db.update(iterationCycles).set(FAILURE_COLUMNS_CLEARED).where(eq(iterationCycles.id, cycleId));
      }

      validateConfig({
        db: true,
        repo: cycleMode !== "scan",
        jira: cycleMode !== "scan",
        github: cycleMode === "full",
      });

      logger.info("orchestrate", `${opts.resume ? "Resuming" : "Starting"} pipeline — cycle ${cycleId} (mode: ${cycleMode})`);
      logger.info(
        "orchestrate",
        `Flow: recoverDanglingWork → scan → [mode=scan? finish : triage (verify + decide)] → [mode=triage? preProcessEmail → finish : preProcessEmail → prepareBranch → fix (all tickets) → push → reviewBranch → mergeBranch (direct, no PR) / fixBranch (autofix) → cleanup → scan → triage → [all resolved?] → release (PR to main + email), else continue]`,
      );

      if (cycleMode === "full") {
        await assertRepoReadyForCycle();
      }

      const { initObservability } = await import("../integrations/observability.js");
      await initObservability();

      const compiled = opts.compileGraph ? await opts.compileGraph() : await compileWithCheckpointer();

      const input = opts.resume
        ? await resumeInput(compiled, cycleId, cycleMode, opts.resume.failedNode)
        : initialCycleState(cycleId, cycleMode);
      if (opts.resume?.beforeRun) await opts.resume.beforeRun();

      phase = "graph";
      await runWithPipelineContext({ pipeline_run_id: cycleId, cycle_number: 0 }, async () =>
        runIssueResolutionPipeline(async () => {
          await compiled.invoke(input, {
            configurable: { thread_id: cycleId },
            recursionLimit: 100,
            // Suppresses LangGraph's internal run tracing (_start_, ChannelWrite, node
            // wrapper runs) — the meaningful agent.* / anthropic.* runs attach directly
            // to the root "ForgeAI" run instead (see agent-tracing.ts).
            callbacks: [new SilentLangGraphTracer()],
          });
        }),
      );
    } catch (err) {
      if (err instanceof ResumeRefusedError) {
        // Not a failure: the graph already finished. Drop the stale failure
        // record so the cycle reads as completed.
        logger.error("orchestrate", err.message);
        try {
          await db.update(iterationCycles).set(FAILURE_COLUMNS_CLEARED).where(eq(iterationCycles.id, cycleId));
        } catch (dbErr) {
          logger.warn("orchestrate", `Could not clear stale failure columns for cycle ${cycleId}: ${(dbErr as Error)?.message ?? dbErr}`);
        }
        throw err;
      }
      const { category, reason } = categorizeCycleFailure(err);
      logger.error("orchestrate", `Cycle ${cycleId} failed (${category}): ${reason}`, err);
      logger.error("orchestrate", formatCycleFailedSentinel(category, reason));
      // Record the failed step BEFORE closing the epic, so the comment names it
      // and the cycle stays resumable even when no node recorded a failure.
      const failedNode = await ensureFailureRecorded(cycleId, runStartedAt, opts.resume?.failedNode ?? phase, err);
      await closeEpicOnFailure(cycleId, err, failedNode);
      throw err;
    } finally {
      await db
        .update(iterationCycles)
        .set({ endedAt: new Date() })
        .where(and(eq(iterationCycles.id, cycleId), isNull(iterationCycles.endedAt)));
    }
  });
}
