/**
 * Client-safe (no DB import) shapes of the history API. Dates are ISO strings;
 * every free-text error/note field is already passed through sanitizeLogLine.
 */
import type { CycleState } from "./cycle-state";
import type { RunFailure } from "./types";

export interface CycleSummary {
  id: string;
  cycleNumber: number;
  mode: string;
  startedAt: string;
  endedAt: string | null;
  state: CycleState;
  epicKey: string | null;
  /** Ticket counts by status (only statuses that occur). */
  ticketCounts: Record<string, number>;
  ticketTotal: number;
  /** Failure recorded on the cycle row; null when none or when abandoned. */
  failure: RunFailure | null;
}

export interface StepRow {
  id: string;
  cycleId: string;
  agent: string;
  node: string;
  ticketId: string | null;
  /** jiraKey of the ticket the step is scoped to (joined by ticketId). */
  jiraKey: string | null;
  /** running | success | failed | retried | skipped */
  status: string;
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  errorCategory: string | null;
  errorMessage: string | null;
  requestId: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  branch: string | null;
}

export interface TicketRow {
  id: string;
  jiraKey: string | null;
  epicKey: string | null;
  category: string;
  status: string;
  createdAt: string;
  issueCount: number;
}

export interface TransitionRow {
  id: string;
  ticketId: string;
  fromStatus: string | null;
  toStatus: string;
  actor: string;
  at: string;
  note: string | null;
}

export interface TicketHistory {
  ticket: TicketRow;
  transitions: TransitionRow[];
}

export interface CycleHistory {
  cycle: CycleSummary;
  steps: StepRow[];
  tickets: TicketHistory[];
}
