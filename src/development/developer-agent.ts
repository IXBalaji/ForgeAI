import "dotenv/config";
import { join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { eq, inArray } from "drizzle-orm";
import { traceable } from "langsmith/traceable";
import { traceAnthropicAgentSdkQuery } from "../observability/anthropic-tracing.js";
import type { PipelineAgentName } from "../observability/pipeline-context.js";
import { db } from "../db/client.js";
import { setTicketStatus } from "../lib/ticket-status.js";
import { tickets, fixAttempts, issues } from "../db/schema.js";
import { run } from "../lib/exec.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { getVcsProvider } from "../integrations/vcs/factory.js";
import { LABEL_PREFIX_SLUG, DEVELOPER_MODEL, DEVELOPER_EFFORT, DEVELOPER_MAX_TURNS } from "../lib/config.js";
import { buildSystemPrompt, buildUserPrompt } from "./prompt-builder.js";
import { gitRepoMutex } from "../lib/mutex.js";
import { ensureGitIdentity } from "../lib/git-identity.js";
import { assertTargetRepoConfigured, ensureFreshQaBase } from "../lib/repo-config.js";
import { categorize } from "../triage/categorize.js";
import { logger } from "../lib/logger.js";

const TARGET_REPO_PATH = process.env.TARGET_REPO_PATH ?? "";
const QA_BRANCH = process.env.GITHUB_QA_BRANCH ?? "qa";
const MAX_RETRIES = parseInt(process.env.DEVELOPER_MAX_RETRIES ?? "1", 10);

const tracker = getTrackerProvider();
const vcs = getVcsProvider();

export interface DeveloperResult {
  fixAttemptId: string | null;
  branch: string;
  prUrl: string | null;
}

export interface BatchFixResult {
  ticketId: string;
  commitSha: string | null;
  jiraKey: string | null;
}

/**
 * Records a fix_attempts row per ticket for a commit on the shared batch
 * branch. Without this, deploy-agent's checkMergeReadiness (which
 * independently re-queries fix_attempts/review_results rather than trusting
 * in-memory graph state) can never find an "approved" review for these
 * tickets and would block every merge forever.
 */
export async function recordFixAttempts(ticketIds: string[], branch: string, commitSha: string): Promise<void> {
  const runId = `dev-${Date.now()}`;
  for (const ticketId of ticketIds) {
    const previous = await db.select().from(fixAttempts).where(eq(fixAttempts.ticketId, ticketId));
    await db.insert(fixAttempts).values({
      ticketId,
      branch,
      commitSha,
      pushStatus: "pending",
      developerAgentRunId: runId,
      attemptNumber: previous.length + 1,
    });
  }
}

async function ensureWorktree(branch: string, worktreeDir: string): Promise<void> {
  // Always base the worktree on origin/<qa> so we start from the latest remote
  // state — using a local branch ref can be stale if a previous deploy merged
  // into qa remotely but we never pulled.
  const startPoint = `origin/${QA_BRANCH}`;
  try {
    await run("git", ["worktree", "add", "-b", branch, worktreeDir, startPoint], TARGET_REPO_PATH);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes("already exists")) {
      logger.warn(`developer`, `Branch/worktree "${branch}" already exists — cleaning up and retrying.`);
      try { await run("git", ["worktree", "remove", worktreeDir, "--force"], TARGET_REPO_PATH); } catch { /* may not exist on disk */ }
      try { await run("git", ["branch", "-D", branch], TARGET_REPO_PATH); } catch { /* may not exist */ }
      await run("git", ["worktree", "add", "-b", branch, worktreeDir, startPoint], TARGET_REPO_PATH);
    } else {
      throw err;
    }
  }
}

async function runAgentWithRetry(
  prompt: string,
  worktreeDir: string,
  opts?: {
    issue_id?: string | null;
    operation_name?: string;
    agent_name?: PipelineAgentName;
    systemPrompt?: string;
  },
): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    logger.warn("developer", "ANTHROPIC_API_KEY not set — skipping the actual fix, worktree left in place.");
    return;
  }

  const operation_name = opts?.operation_name ?? "generate_fix";
  try {
    await traceAnthropicAgentSdkQuery({
      agent_name: opts?.agent_name ?? "developer",
      operation_name,
      model_name: DEVELOPER_MODEL,
      issue_id: opts?.issue_id,
      inputs: {
        operation_name,
        issue_id: opts?.issue_id,
        worktree_dir: worktreeDir,
      },
      prompt,
      max_retries: MAX_RETRIES,
      sdkOptions: {
        cwd: worktreeDir,
        allowedTools: ["Read", "Write", "Edit", "Bash", "Grep", "Glob"],
        permissionMode: "acceptEdits",
        model: DEVELOPER_MODEL,
        effort: DEVELOPER_EFFORT,
        // Extended/adaptive thinking is billed as output tokens and is the
        // dominant cost driver on a multi-turn agentic session — a scoped,
        // mechanical accessibility fix doesn't need it.
        thinking: { type: "disabled" },
        maxTurns: DEVELOPER_MAX_TURNS,
        ...(opts?.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
      },
      onAssistantMessage: (content) => {
        logger.info("developer", JSON.stringify(content));
      },
    });
  } catch (err) {
    logger.warn(`developer`, `Agent call failed after ${MAX_RETRIES + 1} attempts: ${(err as Error).message}`);
  }
}

export const runDeveloperAgent = traceable(_runDeveloperAgent, {
  name: "developer.run",
  run_type: "chain",
  metadata: { model: DEVELOPER_MODEL },
});

async function _runDeveloperAgent(ticketId: string): Promise<DeveloperResult> {
  const repoPath = assertTargetRepoConfigured();
  const [ticket] = await db.select().from(tickets).where(eq(tickets.id, ticketId));

  const existingAttempts = await db
    .select()
    .from(fixAttempts)
    .where(eq(fixAttempts.ticketId, ticketId));
  const attemptNumber = existingAttempts.length + 1;

  const shortId = ticketId.slice(0, 8);
  const jiraSlug = ticket?.jiraKey ? `${ticket.jiraKey}-` : "";
  const branch = `${LABEL_PREFIX_SLUG}/${jiraSlug}${shortId}-attempt-${attemptNumber}`;
  const worktreeDir = join(TARGET_REPO_PATH, "..", `.worktrees`, branch.replace(/\//g, "-"));

  // Serialize git worktree creation — git holds a repo-level lock
  let releaseLock = await gitRepoMutex.acquire();
  try {
    await ensureFreshQaBase(repoPath);
    await ensureWorktree(branch, worktreeDir);
  } finally {
    releaseLock();
  }

  // Early exit if the ticket has no resolvable issues — avoids wasting 5+ min on an empty SDK call
  const rawIssueIds = (ticket?.issueIds as string[]) ?? [];
  let ticketIssues = rawIssueIds.length > 0
    ? await db.select().from(issues).where(inArray(issues.id, rawIssueIds))
    : [];

  if (ticketIssues.length === 0 && ticket?.category) {
    logger.warn(`developer`, `Ticket ${ticketId} has no linked issues — searching by category "${ticket.category}"...`);
    const allIssues = await db.select().from(issues).where(eq(issues.status, "ticketed"));
    const matched = allIssues.filter((i) => categorize(i.wcagRule) === ticket.category);
    if (matched.length > 0) {
      logger.info(`developer`, `Found ${matched.length} issue(s) matching category "${ticket.category}" — linking to ticket.`);
      const matchedIds = matched.map((i) => i.id);
      await db.update(tickets).set({ issueIds: matchedIds }).where(eq(tickets.id, ticketId));
      ticketIssues = matched;
    }
  }

  if (ticketIssues.length === 0) {
    logger.warn(`developer`, `Ticket ${ticketId} has no resolvable issues — skipping SDK agent.`);
    logger.warn(`developer`, `  ticket.issueIds (${rawIssueIds.length}): ${JSON.stringify(rawIssueIds)}`);
    logger.warn(`developer`, `  issues found in DB: ${ticketIssues.length}`);
    if (rawIssueIds.length > 0) {
      logger.warn(`developer`, `  ⚠ The issueIds exist on the ticket but no matching rows were found in the issues table.`);
      logger.warn(`developer`, `  This usually means: (a) issues were created in a different scan run that was deleted,`);
      logger.warn(`developer`, `  (b) the triage step stored stale/incorrect issueIds, or (c) the issues table was truncated.`);
    } else {
      logger.warn(`developer`, `  ⚠ The ticket has an empty issueIds array — triage may not have linked any issues to it.`);
    }
    try { if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do"); } catch (err) {
      logger.warn(`developer`, `Failed to transition ${ticket?.jiraKey} to To Do:`, (err as Error).message?.slice(0, 200));
    }
    await setTicketStatus(ticketId, "open", "developer", "fix did not produce a commit");
    const cleanupLock = await gitRepoMutex.acquire();
    try {
      await run("git", ["worktree", "remove", "--force", worktreeDir], TARGET_REPO_PATH);
    } catch { /* best effort */ } finally { cleanupLock(); }
    return { fixAttemptId: null, branch, prUrl: null };
  }

  // Claude SDK fix runs unlocked — multiple tickets fix in parallel
  const systemPrompt = buildSystemPrompt();
  const prompt = await buildUserPrompt(ticketId);
  logger.info(`developer`, `── SDK agent starting for ticket ${ticketId} on branch ${branch} ──`);
  logger.info(`developer`, `  Worktree: ${worktreeDir}`);
  logger.info(`developer`, `  Prompt length: ${prompt.length} chars (system: ${systemPrompt.length} chars)`);
  const sdkStart = Date.now();
  await runAgentWithRetry(prompt, worktreeDir, { issue_id: ticketId, operation_name: "generate_fix", systemPrompt });
  const sdkDuration = ((Date.now() - sdkStart) / 1000).toFixed(1);
  logger.info(`developer`, `── SDK agent finished for ticket ${ticketId} (${sdkDuration}s) ──`);

  // Log raw working tree state before acquiring lock — shows what the SDK
  // agent actually touched, independent of git add / commit.
  try {
    const { stdout: rawStatus } = await run("git", ["status", "--short"], worktreeDir);
    if (rawStatus.trim()) {
      logger.info(`developer`, `Working tree changes after SDK (ticket ${ticketId}):`);
      for (const line of rawStatus.trim().split("\n")) {
        logger.info(`developer`, `  ${line}`);
      }
    } else {
      logger.warn(`developer`, `Working tree is clean after SDK — no files were modified (ticket ${ticketId}).`);
    }
  } catch {
    logger.warn(`developer`, `Could not read working tree status for ticket ${ticketId}.`);
  }

  // Re-acquire lock for commit, push, and worktree cleanup
  let commitSha: string | null = null;
  let pushStatus: "pending" | "pushed" | "failed" = "pending";
  const prUrl: string | null = null;
  let fixAttemptId: string | null = null;

  releaseLock = await gitRepoMutex.acquire();
  try {
    // Remove Windows reserved device names (nul, con, prn, aux, etc.) that the
    // Claude SDK agent may have created — they break `git add` on Windows.
    try {
      const { stdout: lsOut } = await run(
        "git", ["ls-files", "--others", "--exclude-standard"], worktreeDir,
      );
      const reserved = /^(nul|con|prn|aux|com[0-9]|lpt[0-9])(\..+)?$/i;
      for (const f of lsOut.split("\n").map((l) => l.trim()).filter(Boolean)) {
        if (reserved.test(f.split("/").pop()!)) {
          logger.warn(`developer`, `Removing Windows-reserved file: ${f}`);
          await run("git", ["rm", "-f", "--", f], worktreeDir).catch(() =>
            rm(resolve(worktreeDir, f), { force: true }).catch(() => {}),
          );
        }
      }
    } catch {
      // best-effort cleanup
    }

    await run("git", ["add", "-A"], worktreeDir);

    const { stdout: statusOut } = await run("git", ["status", "--porcelain"], worktreeDir);
    if (statusOut.trim().length === 0) {
      logger.warn(`developer`, `No file changes detected for ticket ${ticketId} — the SDK agent did not modify any files.`);
    } else {
      const changedFiles = statusOut.trim().split("\n");
      logger.info(`developer`, `── Changes by SDK agent on branch ${branch} (${changedFiles.length} file(s)) ──`);
      for (const line of changedFiles) {
        logger.info(`developer`, `  ${line}`);
      }

      const { stdout: diffStat } = await run("git", ["diff", "--cached", "--stat"], worktreeDir);
      if (diffStat.trim()) {
        logger.info(`developer`, `── Diff summary ──`);
        for (const line of diffStat.trim().split("\n")) {
          logger.info(`developer`, `  ${line}`);
        }
      }

      const jiraRef = ticket?.jiraKey ? ` [${ticket.jiraKey}]` : "";
      await ensureGitIdentity(worktreeDir);
      await run("git", ["commit", "-m", `fix(${LABEL_PREFIX_SLUG}):${jiraRef} ${branch}`], worktreeDir);
      const { stdout } = await run("git", ["rev-parse", "HEAD"], worktreeDir);
      commitSha = stdout.trim();
      logger.info(`developer`, `Committed ${commitSha} on branch ${branch}`);
    }

    if (commitSha) {
      const authRemote = vcs.authenticatedRemoteUrl();
      if (authRemote) {
        await run("git", ["remote", "set-url", "origin", authRemote], worktreeDir);
      }

      const PUSH_MAX_RETRIES = 3;
      for (let pushAttempt = 0; pushAttempt < PUSH_MAX_RETRIES; pushAttempt++) {
        try {
          await run("git", ["-c", "credential.helper=", "push", "-u", "origin", branch], worktreeDir);
          pushStatus = "pushed";
          break;
        } catch (err) {
          const isLast = pushAttempt >= PUSH_MAX_RETRIES - 1;
          if (isLast) {
            pushStatus = "failed";
            logger.error(`developer`, `Push failed after ${PUSH_MAX_RETRIES} attempts for branch ${branch}.`, err);
            try { if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do"); } catch (jiraErr) {
              logger.warn(`developer`, `Failed to transition ${ticket?.jiraKey} to To Do:`, (jiraErr as Error).message?.slice(0, 200));
            }
            await setTicketStatus(ticketId, "open", "developer", "fix did not produce a commit");
            throw err;
          }
          const delay = Math.min(1000 * 2 ** pushAttempt, 10000);
          logger.warn(`developer`, `Push attempt ${pushAttempt + 1} failed, retrying in ${delay / 1000}s...`, (err as Error).message);
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    }

    // Only create a fix attempt record and advance the ticket if we actually
    // committed and pushed. Otherwise leave the ticket as "open" so the graph
    // recovery logic retries it on the next cycle.
    if (!commitSha) {
      logger.warn(`developer`, `No commit produced for ticket ${ticketId} on branch ${branch} — resetting ticket.`);
      try { if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do"); } catch (err) {
        logger.warn(`developer`, `Failed to transition ${ticket?.jiraKey} to To Do:`, (err as Error).message?.slice(0, 200));
      }
      await setTicketStatus(ticketId, "open", "developer", "fix did not produce a commit");
    } else {
      const [attempt] = await db
        .insert(fixAttempts)
        .values({
          ticketId,
          branch,
          commitSha,
          pushStatus,
          prUrl,
          developerAgentRunId: `dev-${Date.now()}`,
          attemptNumber,
        })
        .returning();

      fixAttemptId = attempt.id;

      await setTicketStatus(ticketId, "in_review", "developer", "fix committed");
    }

    try {
      await run("git", ["worktree", "remove", "--force", worktreeDir], TARGET_REPO_PATH);
    } catch {
      logger.warn(`developer`, `Could not remove worktree at ${worktreeDir} — clean up manually.`);
    }
  } finally {
    releaseLock();
  }

  return { fixAttemptId, branch, prUrl };
}

/**
 * Fix a single ticket on an existing shared branch/worktree. Commits with the
 * Jira key in the message but does NOT push — the orchestrator pushes once
 * after all tickets are fixed.
 */
export const fixTicketOnBranch = traceable(_fixTicketOnBranch, {
  name: "developer.fix_ticket",
  run_type: "chain",
  metadata: { model: DEVELOPER_MODEL },
});

async function _fixTicketOnBranch(ticketId: string, worktreeDir: string): Promise<BatchFixResult> {
  const [ticket] = await db.select().from(tickets).where(eq(tickets.id, ticketId));

  const rawIssueIds = (ticket?.issueIds as string[]) ?? [];
  let ticketIssues = rawIssueIds.length > 0
    ? await db.select().from(issues).where(inArray(issues.id, rawIssueIds))
    : [];

  if (ticketIssues.length === 0 && ticket?.category) {
    logger.warn(`developer`, `Ticket ${ticketId} has no linked issues — searching by category "${ticket.category}"...`);
    const allIssues = await db.select().from(issues).where(eq(issues.status, "ticketed"));
    const matched = allIssues.filter((i) => categorize(i.wcagRule) === ticket.category);
    if (matched.length > 0) {
      logger.info(`developer`, `Found ${matched.length} issue(s) matching category "${ticket.category}" — linking to ticket.`);
      const matchedIds = matched.map((i) => i.id);
      await db.update(tickets).set({ issueIds: matchedIds }).where(eq(tickets.id, ticketId));
      ticketIssues = matched;
    }
  }

  if (ticketIssues.length === 0) {
    logger.warn(`developer`, `Ticket ${ticketId} has no resolvable issues — skipping.`);
    try { if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do"); } catch (err) {
      logger.warn(`developer`, `Failed to transition ${ticket?.jiraKey} to To Do:`, (err as Error).message?.slice(0, 200));
    }
    await setTicketStatus(ticketId, "open", "developer", "fix did not produce a commit");
    return { ticketId, commitSha: null, jiraKey: ticket?.jiraKey ?? null };
  }

  const systemPrompt = buildSystemPrompt();
  const prompt = await buildUserPrompt(ticketId);
  const jiraRef = ticket?.jiraKey ?? ticketId.slice(0, 8);
  logger.info(`developer`, `── SDK agent starting for ${jiraRef} ──`);
  const sdkStart = Date.now();
  await runAgentWithRetry(prompt, worktreeDir, { issue_id: ticketId, operation_name: "generate_fix", systemPrompt });
  const sdkDuration = ((Date.now() - sdkStart) / 1000).toFixed(1);
  logger.info(`developer`, `── SDK agent finished for ${jiraRef} (${sdkDuration}s) ──`);

  // Remove Windows reserved device names
  try {
    const { stdout: lsOut } = await run(
      "git", ["ls-files", "--others", "--exclude-standard"], worktreeDir,
    );
    const reserved = /^(nul|con|prn|aux|com[0-9]|lpt[0-9])(\..+)?$/i;
    for (const f of lsOut.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (reserved.test(f.split("/").pop()!)) {
        logger.warn(`developer`, `Removing Windows-reserved file: ${f}`);
        await run("git", ["rm", "-f", "--", f], worktreeDir).catch(() =>
          rm(resolve(worktreeDir, f), { force: true }).catch(() => {}),
        );
      }
    }
  } catch { /* best-effort */ }

  await run("git", ["add", "-A"], worktreeDir);
  const { stdout: statusOut } = await run("git", ["status", "--porcelain"], worktreeDir);

  if (statusOut.trim().length === 0) {
    logger.warn(`developer`, `No file changes for ${jiraRef} — SDK agent did not modify any files.`);
    try { if (ticket?.jiraKey) await tracker.transitionTicket(ticket.jiraKey, "To Do"); } catch (err) {
      logger.warn(`developer`, `Failed to transition ${ticket?.jiraKey} to To Do:`, (err as Error).message?.slice(0, 200));
    }
    await setTicketStatus(ticketId, "open", "developer", "fix did not produce a commit");
    return { ticketId, commitSha: null, jiraKey: ticket?.jiraKey ?? null };
  }

  const changedFiles = statusOut.trim().split("\n");
  logger.info(`developer`, `Changes for ${jiraRef} (${changedFiles.length} file(s)):`);
  for (const line of changedFiles) logger.info(`developer`, `  ${line}`);

  const commitMsg = `fix(${LABEL_PREFIX_SLUG}): [${ticket?.jiraKey ?? ticketId.slice(0, 8)}] ${ticket?.category ?? "accessibility fix"}`;
  await ensureGitIdentity(worktreeDir);
  await run("git", ["commit", "-m", commitMsg], worktreeDir);
  const { stdout: shaOut } = await run("git", ["rev-parse", "HEAD"], worktreeDir);
  const commitSha = shaOut.trim();
  logger.info(`developer`, `Committed ${commitSha} for ${jiraRef}`);

  const { stdout: branchOut } = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], worktreeDir);
  await recordFixAttempts([ticketId], branchOut.trim(), commitSha);

  await setTicketStatus(ticketId, "in_review", "developer", "fix committed");

  return { ticketId, commitSha, jiraKey: ticket?.jiraKey ?? null };
}

/**
 * Fix build/lint errors on an existing worktree. Called when the reviewer
 * rejects a batch due to build failures. The agent sees the exact error
 * output and fixes it in place, then commits.
 */
export const fixBuildErrors = traceable(_fixBuildErrors, {
  name: "autofix.fix_build_errors",
  run_type: "chain",
  metadata: { model: DEVELOPER_MODEL },
});

async function _fixBuildErrors(worktreeDir: string, reviewComments: string): Promise<string | null> {
  const prompt = [
    `The reviewer rejected the branch because the build/lint/test failed.`,
    `You MUST fix these errors. The worktree already contains the code changes.`,
    ``,
    `CRITICAL: You are working inside a git worktree. ALL file reads and edits MUST stay within your current working directory.`,
    ``,
    `Reviewer output:`,
    reviewComments,
    ``,
    `STEPS:`,
    `1. Read the error output carefully — it tells you exactly which file and line has the problem.`,
    `2. Fix each error. Common issues: unused imports (remove them), type errors, syntax errors.`,
    `3. Run the build command (e.g. "npm run build" or "npx tsc --noEmit") to verify the fix.`,
    `4. If there are still errors, fix them and rebuild until the build passes.`,
    `5. Do NOT introduce new features or change functionality — only fix the errors.`,
  ].join("\n");

  logger.info(`developer`, `── Autofix starting for build errors ──`);
  const sdkStart = Date.now();
  await runAgentWithRetry(prompt, worktreeDir, {
    operation_name: "fix_build_errors",
    agent_name: "autofix",
    systemPrompt: buildSystemPrompt(),
  });
  const sdkDuration = ((Date.now() - sdkStart) / 1000).toFixed(1);
  logger.info(`developer`, `── Autofix finished (${sdkDuration}s) ──`);

  await run("git", ["add", "-A"], worktreeDir);
  const { stdout: statusOut } = await run("git", ["status", "--porcelain"], worktreeDir);

  if (statusOut.trim().length === 0) {
    logger.warn(`developer`, `Autofix made no changes.`);
    return null;
  }

  const commitMsg = `fix(${LABEL_PREFIX_SLUG}): fix build errors from review feedback`;
  await ensureGitIdentity(worktreeDir);
  await run("git", ["commit", "-m", commitMsg], worktreeDir);
  const { stdout: shaOut } = await run("git", ["rev-parse", "HEAD"], worktreeDir);
  const commitSha = shaOut.trim();
  logger.info(`developer`, `Autofix committed: ${commitSha}`);
  return commitSha;
}
