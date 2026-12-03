/**
 * Pure helpers that turn a cycle's recorded agent steps and ticket history
 * into the cycle-detail views: the stage strip, the key-event activity feed
 * and the per-ticket progress. DB-free and DOM-free.
 */
import type { CycleSummary, StepRow, TicketHistory } from "./history-types";
import { formatDuration, stepDurationMs } from "./history-layout";
import type { RunMode, Stage } from "./types";

/** The canonical pipeline, used by the dashboard, Live run, Cycle detail and About. */
export const PIPELINE_STAGES: readonly Exclude<Stage, "unknown">[] = [
  "scan",
  "triage",
  "fix",
  "review",
  "autofix",
  "deploy",
  "cleanup",
  "verify",
  "release",
];

export const STAGES_BY_MODE: Record<RunMode, readonly Exclude<Stage, "unknown">[]> = {
  scan: ["scan"],
  triage: ["scan", "triage"],
  full: PIPELINE_STAGES,
};

export const STAGE_NAME: Record<Stage, string> = {
  scan: "Scan",
  triage: "Classify",
  fix: "Fix",
  review: "Review",
  autofix: "Auto-fix",
  deploy: "Deploy",
  cleanup: "Cleanup",
  verify: "Verify",
  release: "Release",
  unknown: "Working",
};

/** Graph node (see src/orchestrator/step-tracking.ts NODE_AGENT) → pipeline stage. null = not shown as a stage. */
const NODE_STAGE: Record<string, Stage | null> = {
  scan: "scan",
  triage: "triage",
  preProcessEmail: "triage",
  prepareBranch: "fix",
  fixNext: "fix",
  fixBranch: "autofix",
  pushBranch: "review",
  reviewBranch: "review",
  mergeBranch: "deploy",
  cleanup: "cleanup",
  release: "release",
  finish: "release",
  recoverDanglingWork: null,
  // Sub-steps recorded for individual LLM calls (see agentForPipelineAgent); they nest inside the nodes above.
  issue_classification: "triage",
  generate_fix: "fix",
  review_changes: "review",
};

/** Nodes that mark a milestone in the activity feed; sub-steps and housekeeping nodes only appear when they fail. */
const MILESTONE_NODES = new Set(Object.keys({
  scan: 1, triage: 1, preProcessEmail: 1, prepareBranch: 1, fixNext: 1, fixBranch: 1, pushBranch: 1,
  reviewBranch: 1, mergeBranch: 1, cleanup: 1, release: 1,
}));

/** Wording for the first occurrence of a graph node in the activity feed. */
const NODE_TITLE: Record<string, string> = {
  scan: "Scan started",
  triage: "Classification started",
  preProcessEmail: "Pre-process report emailed",
  prepareBranch: "Orchestrator prepared the fix branch",
  fixNext: "Developer started fixing tickets",
  fixBranch: "Auto-fix pass started",
  pushBranch: "Fix branch pushed",
  reviewBranch: "Reviewer started",
  mergeBranch: "Approved branch merged and deployed",
  cleanup: "Cleanup started",
  recoverDanglingWork: "Recovered unfinished work",
  finish: "Orchestrator finished the cycle",
  release: "Release started",
};

/** Time of the first merge: scan/triage steps after it are the verification pass. */
function firstMergeMs(steps: StepRow[]): number | null {
  const merges = steps.filter((s) => s.node === "mergeBranch").map((s) => Date.parse(s.startedAt));
  return merges.length > 0 ? Math.min(...merges) : null;
}

export function stageForStep(step: StepRow, mergeMs: number | null): Stage | null {
  const base = NODE_STAGE[step.node];
  if (base === undefined) return null;
  if ((base === "scan" || base === "triage") && mergeMs !== null && Date.parse(step.startedAt) > mergeMs) {
    return "verify";
  }
  return base;
}

export type StageState = "done" | "running" | "failed" | "idle";

export interface StageSummary {
  stage: Exclude<Stage, "unknown">;
  label: string;
  state: StageState;
  durationMs: number | null;
  retries: number;
  /** One-line result under the duration. */
  result: string;
}

export function summarizeStages(
  mode: RunMode,
  steps: StepRow[],
  ticketTotal: number,
  now: number | null,
): StageSummary[] {
  const mergeMs = firstMergeMs(steps);
  const byStage = new Map<Stage, StepRow[]>();
  for (const s of steps) {
    const st = stageForStep(s, mergeMs);
    if (st) byStage.set(st, [...(byStage.get(st) ?? []), s]);
  }
  return STAGES_BY_MODE[mode].map((stage) => {
    const list = byStage.get(stage) ?? [];
    const label = STAGE_NAME[stage];
    if (list.length === 0) return { stage, label, state: "idle", durationMs: null, retries: 0, result: "Did not run" };
    const retries = list.filter((s) => s.status === "retried").length;
    const running = list.some((s) => s.status === "running");
    // A failed step that a later step of the same node/ticket recovered is a retry, not a failure.
    const failed = list.some(
      (s) =>
        s.status === "failed" &&
        !list.some((o) => o !== s && o.node === s.node && o.ticketId === s.ticketId && o.status === "success" && o.startedAt > s.startedAt),
    );
    // Union of the step intervals: LLM sub-steps nest inside their node, so summing would double count.
    const spans = list
      .map((s) => {
        const start = Date.parse(s.startedAt);
        const d = stepDurationMs(s, now);
        return d === null ? null : ([start, start + d] as [number, number]);
      })
      .filter((x): x is [number, number] => x !== null)
      .sort((a, b) => a[0] - b[0]);
    let total = 0;
    let cursor = -Infinity;
    for (const [a, b] of spans) {
      const from = Math.max(a, cursor);
      if (b > from) total += b - from;
      cursor = Math.max(cursor, b);
    }
    const state: StageState = failed ? "failed" : running ? "running" : "done";
    let result = "Completed";
    if (failed) result = "Failed";
    else if (running) result = "In progress";
    else if (stage === "triage" && ticketTotal > 0) result = `${ticketTotal} ticket${ticketTotal === 1 ? "" : "s"}`;
    else if (stage === "fix") {
      const fixed = new Set(list.filter((s) => s.node === "fixNext" && s.status === "success" && s.ticketId).map((s) => s.ticketId));
      if (fixed.size > 0) result = `${fixed.size} ticket${fixed.size === 1 ? "" : "s"} fixed`;
    }
    return { stage, label, state, durationMs: total, retries, result };
  });
}

export interface ActivityEvent {
  id: string;
  /** Milliseconds from the cycle start. */
  atMs: number;
  tone: "default" | "warn" | "done";
  title: string;
  detail?: string;
  /** Set on failure events: the step whose error "View error" opens. */
  stepId?: string;
}

const keysOf = (steps: StepRow[]) => [...new Set(steps.map((s) => s.jiraKey).filter((k): k is string => !!k))];

/** Key orchestrator/agent milestones, ticket completions and failures — not every step. */
export function buildActivity(
  cycle: Pick<CycleSummary, "startedAt" | "endedAt" | "state" | "failure">,
  steps: StepRow[],
  tickets: TicketHistory[],
): ActivityEvent[] {
  const origin = Date.parse(cycle.startedAt);
  const at = (iso: string) => Math.max(0, Date.parse(iso) - origin);
  const mergeMs = firstMergeMs(steps);
  const events: ActivityEvent[] = [];

  const seen = new Set<string>();
  for (const s of steps) {
    const stage = stageForStep(s, mergeMs);
    const key = `${s.node}:${stage ?? ""}`;
    if (!seen.has(key) && MILESTONE_NODES.has(s.node)) {
      seen.add(key);
      const same = steps.filter((o) => `${o.node}:${stageForStep(o, mergeMs) ?? ""}` === key);
      const keys = keysOf(same);
      const title = stage === "verify" && (s.node === "scan" || s.node === "triage")
        ? `Verification ${s.node === "scan" ? "scan" : "classification"} started`
        : (NODE_TITLE[s.node] ?? `${s.agent} · ${s.node}`);
      events.push({
        id: `start-${s.id}`,
        atMs: at(s.startedAt),
        tone: "default",
        title,
        detail: keys.length > 0 ? `${s.agent} · ${keys.slice(0, 4).join(", ")}${keys.length > 4 ? ` +${keys.length - 4}` : ""}` : s.agent === "orchestrator" ? undefined : s.agent,
      });
    }
    if (s.status === "failed" || s.status === "retried") {
      const recovered =
        s.status === "retried" ||
        steps.some((o) => o !== s && o.node === s.node && o.ticketId === s.ticketId && o.status === "success" && o.startedAt > s.startedAt);
      events.push({
        id: `fail-${s.id}`,
        atMs: at(s.endedAt ?? s.startedAt),
        tone: "warn",
        title: `${s.node}${s.jiraKey ? ` ${s.jiraKey}` : ""} failed${recovered ? " — retried automatically" : ""}`,
        detail: recovered ? "A later step succeeded" : undefined,
        stepId: s.id,
      });
    }
  }

  const done = tickets.flatMap((t) => t.transitions.filter((x) => x.toStatus === "done").map((x) => ({ key: t.ticket.jiraKey, at: x.at })));
  if (done.length > 0) {
    const last = done.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
    const keys = done.map((d) => d.key).filter((k): k is string => !!k);
    events.push({
      id: "tickets-done",
      atMs: at(last.at),
      tone: "default",
      title: `${done.length} ticket${done.length === 1 ? "" : "s"} moved to Done`,
      detail: keys.slice(0, 4).join(", ") || undefined,
    });
  }

  if (cycle.endedAt) {
    if (cycle.state === "completed") {
      events.push({ id: "end", atMs: at(cycle.endedAt), tone: "done", title: "Cycle completed", detail: `Total ${formatDuration(at(cycle.endedAt))}` });
    } else if (cycle.state === "failed" && cycle.failure) {
      events.push({ id: "end", atMs: at(cycle.endedAt), tone: "warn", title: `Cycle failed at ${cycle.failure.node}` });
    }
  }

  return events.sort((a, b) => a.atMs - b.atMs);
}

/** Segments of the 4-step ticket progress bar. */
export const TICKET_PROGRESS = ["open", "in_progress", "in_review", "done"] as const;

export function ticketProgress(status: string): { filled: number; attention: boolean } {
  const i = TICKET_PROGRESS.indexOf(status as (typeof TICKET_PROGRESS)[number]);
  if (i >= 0) return { filled: i + 1, attention: false };
  // parked / flagged stop short of Done and need a human.
  return { filled: 3, attention: true };
}

/** "Fixed +3:47" / "Verified +11:35" offsets (ms from cycle start), null when never reached. */
export function ticketMilestones(history: TicketHistory, cycleStartedAt: string): { fixedMs: number | null; doneMs: number | null } {
  const origin = Date.parse(cycleStartedAt);
  const first = (status: string) => {
    const t = history.transitions.find((x) => x.toStatus === status);
    return t ? Math.max(0, Date.parse(t.at) - origin) : null;
  };
  return { fixedMs: first("in_review"), doneMs: first("done") };
}

/** Number of recovered (retried or later-succeeded) failures, for "1 step failed and recovered". */
export function recoveredFailures(steps: StepRow[]): number {
  return steps.filter(
    (s) =>
      s.status === "retried" ||
      (s.status === "failed" &&
        steps.some((o) => o !== s && o.node === s.node && o.ticketId === s.ticketId && o.status === "success" && o.startedAt > s.startedAt)),
  ).length;
}

/**
 * Anomaly rule for the History notice: a cycle is "stuck-looking" when it ran
 * for more than 2 hours, or for more than 10x the median of finished cycles.
 */
export const STUCK_ABSOLUTE_MS = 2 * 60 * 60 * 1000;
export const STUCK_MEDIAN_FACTOR = 10;

export function findLongCycles<T extends { startedAt: string; endedAt: string | null }>(cycles: T[]): T[] {
  const durations = cycles
    .filter((c) => c.endedAt)
    .map((c) => Date.parse(c.endedAt as string) - Date.parse(c.startedAt))
    .filter((d) => Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);
  const median = durations.length > 0 ? durations[Math.floor(durations.length / 2)] : 0;
  return cycles.filter((c) => {
    if (!c.endedAt) return false;
    const d = Date.parse(c.endedAt) - Date.parse(c.startedAt);
    return d > STUCK_ABSOLUTE_MS || (median > 0 && d > median * STUCK_MEDIAN_FACTOR);
  });
}

/** The outcome as a sentence — the title of the cycle detail page. */
export function cycleHeadline(
  cycle: Pick<CycleSummary, "mode" | "state" | "startedAt" | "endedAt" | "failure" | "ticketTotal">,
  tickets: TicketHistory[],
): string {
  const ms = cycle.endedAt ? Date.parse(cycle.endedAt) - Date.parse(cycle.startedAt) : null;
  const took = ms !== null && Number.isFinite(ms) && ms >= 0 ? ` in ${formatDuration(ms)}` : "";
  if (cycle.state === "running") return "Cycle in progress";
  if (cycle.state === "abandoned") return "Cycle abandoned";
  if (cycle.state === "failed") return cycle.failure ? `Failed at ${cycle.failure.node}${took}` : `Cycle failed${took}`;
  if (cycle.mode === "scan") return `Scan report completed${took}`;
  const issues = (list: TicketHistory[]) => list.reduce((n, t) => n + t.ticket.issueCount, 0);
  const total = issues(tickets);
  if (cycle.mode === "triage") {
    return tickets.length === 0 ? `No tickets needed${took}` : `Created ${tickets.length} ticket${tickets.length === 1 ? "" : "s"} for ${total} accessibility issue${total === 1 ? "" : "s"}${took}`;
  }
  if (tickets.length === 0) return `Completed${took} — no tickets needed`;
  const fixed = issues(tickets.filter((t) => t.ticket.status === "done"));
  return `Fixed ${fixed} of ${total} accessibility issue${total === 1 ? "" : "s"}${took}`;
}
