import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { cycleSteps } from "../db/schema.js";
import type { ClassifiedError } from "../lib/errors/classify.js";
import { logger } from "../lib/logger.js";
import { redactSecrets } from "../observability/sanitize.js";

export type AgentName = "scan" | "triage" | "developer" | "reviewer" | "deploy" | "release" | "orchestrator";

export type StepStatus = "success" | "failed" | "retried" | "skipped";

/**
 * Single source of truth: graph node -> agent that does the work.
 * Anything not listed is attributed to the orchestrator.
 *
 *   scan                 -> scan
 *   triage               -> triage
 *   preProcessEmail      -> orchestrator (sends the pre-process email)
 *   prepareBranch        -> orchestrator
 *   fixNext, fixBranch   -> developer
 *   pushBranch           -> orchestrator
 *   reviewBranch         -> reviewer
 *   mergeBranch          -> deploy
 *   cleanup              -> orchestrator
 *   recoverDanglingWork  -> orchestrator
 *   finish               -> orchestrator
 *   release              -> release
 */
export const NODE_AGENT: Record<string, AgentName> = {
  scan: "scan",
  triage: "triage",
  preProcessEmail: "orchestrator",
  prepareBranch: "orchestrator",
  fixNext: "developer",
  fixBranch: "developer",
  pushBranch: "orchestrator",
  reviewBranch: "reviewer",
  mergeBranch: "deploy",
  cleanup: "orchestrator",
  recoverDanglingWork: "orchestrator",
  finish: "orchestrator",
  release: "release",
};

export function agentForNode(node: string): AgentName {
  return NODE_AGENT[node] ?? "orchestrator";
}

/** Maps a Claude-call agent name (PipelineAgentName) to an AgentName. */
export function agentForPipelineAgent(name: string): AgentName {
  switch (name) {
    case "scanner":
      return "scan";
    case "triage":
    case "jira_sync":
      return "triage";
    case "developer":
    case "autofix":
      return "developer";
    case "reviewer":
    case "conflict_resolver":
      return "reviewer";
    case "deploy":
      return "deploy";
    case "release":
      return "release";
    default:
      return "orchestrator";
  }
}

export interface StepFinish {
  status: StepStatus;
  error?: ClassifiedError;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface StepHandle {
  id: string;
  finish(r: StepFinish): Promise<void>;
}

const NOOP_HANDLE: StepHandle = { id: "", finish: async () => {} };

function warn(what: string, err: unknown): void {
  logger.warn("step-tracking", `${what}: ${redactSecrets((err as Error)?.message ?? String(err)).slice(0, 300)}`);
}

/**
 * Opens a cycle_steps row (status "running"). Best-effort: never throws; on a
 * DB error returns a no-op handle so the pipeline is never blocked.
 */
export async function startStep(p: {
  cycleId: string;
  agent: AgentName;
  node: string;
  ticketId?: string | null;
  attempt?: number;
  branch?: string | null;
}): Promise<StepHandle> {
  try {
    const id = randomUUID();
    await db.insert(cycleSteps).values({
      id,
      cycleId: p.cycleId,
      agent: p.agent,
      node: p.node,
      ticketId: p.ticketId ?? null,
      status: "running",
      attempt: p.attempt ?? 1,
      startedAt: new Date(),
      branch: p.branch ?? null,
    });
    return {
      id,
      finish: async (r) => {
        try {
          const values: Record<string, unknown> = { endedAt: new Date(), status: r.status };
          if (r.error) {
            values.errorCategory = r.error.kind;
            values.errorMessage = redactSecrets(r.error.message).slice(0, 500);
            values.requestId = r.error.requestId ?? null;
          }
          if (r.model !== undefined) values.model = r.model;
          if (r.inputTokens !== undefined) values.inputTokens = r.inputTokens;
          if (r.outputTokens !== undefined) values.outputTokens = r.outputTokens;
          await db.update(cycleSteps).set(values).where(eq(cycleSteps.id, id));
        } catch (err) {
          warn(`Failed to finish step ${p.node}`, err);
        }
      },
    };
  } catch (err) {
    warn(`Failed to start step ${p.node}`, err);
    return NOOP_HANDLE;
  }
}
