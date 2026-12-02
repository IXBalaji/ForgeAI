/**
 * Read-only history queries: cycle list and one cycle's steps + ticket
 * timelines. SELECT only; every error message/note is sanitized here, so the
 * API and server-rendered pages never expose raw secrets.
 */
import { asc, desc, eq, inArray } from "drizzle-orm";
import { requireDb } from "./db";
import { cycleSteps, iterationCycles, tickets, ticketStatusHistory } from "./schema";
import { deriveCycleState } from "./cycle-state";
import { sanitizeLogLine } from "./sanitize";
import { countTicketsByStatus, groupTransitions } from "./history-layout";
import type { CycleHistory, CycleSummary, StepRow, TicketRow, TransitionRow } from "./history-types";

export type { CycleHistory, CycleSummary, StepRow, TicketRow, TransitionRow } from "./history-types";

const CYCLE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidCycleId(id: unknown): id is string {
  return typeof id === "string" && CYCLE_ID_RE.test(id);
}

const iso = (d: Date | string): string => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());
const isoOrNull = (d: Date | string | null | undefined): string | null => (d ? iso(d) : null);
const clean = (s: string | null | undefined): string | null => (s == null ? null : sanitizeLogLine(s));

type CycleRow = typeof iterationCycles.$inferSelect;

function summarize(row: CycleRow, ticketStatuses: Array<{ status: string }>): CycleSummary {
  const state = deriveCycleState(row);
  const counts = countTicketsByStatus(ticketStatuses);
  return {
    id: row.id,
    cycleNumber: row.cycleNumber,
    mode: row.mode,
    startedAt: iso(row.startedAt),
    endedAt: isoOrNull(row.endedAt),
    state,
    epicKey: row.epicKey,
    ticketCounts: counts,
    ticketTotal: ticketStatuses.length,
    // Abandoned cycles keep failed_node for history but are not failed.
    failure:
      state === "failed" && row.failedNode
        ? {
            node: row.failedNode,
            category: row.errorCategory,
            message: clean(row.errorMessage),
            requestId: row.errorRequestId,
            failedAt: isoOrNull(row.failedAt),
          }
        : null,
  };
}

export async function listCycles(limit = 50): Promise<CycleSummary[]> {
  const db = requireDb();
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
  const rows = await db.select().from(iterationCycles).orderBy(desc(iterationCycles.startedAt)).limit(safeLimit);
  if (rows.length === 0) return [];
  const ticketRows = await db
    .select()
    .from(tickets)
    .where(inArray(tickets.cycleId, rows.map((r) => r.id)));
  return rows.map((r) => summarize(r, ticketRows.filter((t) => t.cycleId === r.id)));
}

export async function getCycleHistory(cycleId: string): Promise<CycleHistory | null> {
  if (!isValidCycleId(cycleId)) return null;
  const db = requireDb();
  const [cycleRow] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId)).limit(1);
  if (!cycleRow) return null;

  const ticketRows = await db
    .select()
    .from(tickets)
    .where(eq(tickets.cycleId, cycleId))
    .orderBy(asc(tickets.createdAt));
  const stepRows = await db
    .select()
    .from(cycleSteps)
    .where(eq(cycleSteps.cycleId, cycleId))
    .orderBy(asc(cycleSteps.startedAt));
  const historyRows =
    ticketRows.length === 0
      ? []
      : await db
          .select()
          .from(ticketStatusHistory)
          .where(inArray(ticketStatusHistory.ticketId, ticketRows.map((t) => t.id)))
          .orderBy(asc(ticketStatusHistory.at));

  const jiraKeyById = new Map(ticketRows.map((t) => [t.id, t.jiraKey]));
  const steps: StepRow[] = stepRows
    .map((s) => ({
      id: s.id,
      cycleId: s.cycleId,
      agent: s.agent,
      node: s.node,
      ticketId: s.ticketId,
      jiraKey: s.ticketId ? (jiraKeyById.get(s.ticketId) ?? null) : null,
      status: s.status,
      attempt: s.attempt,
      startedAt: iso(s.startedAt),
      endedAt: isoOrNull(s.endedAt),
      errorCategory: s.errorCategory,
      errorMessage: clean(s.errorMessage),
      requestId: s.requestId,
      model: s.model,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      branch: s.branch,
    }))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));

  const ticketList: TicketRow[] = ticketRows.map((t) => ({
    id: t.id,
    jiraKey: t.jiraKey,
    epicKey: t.epicKey,
    category: t.category,
    status: t.status,
    createdAt: iso(t.createdAt),
    issueCount: Array.isArray(t.issueIds) ? t.issueIds.length : 0,
  }));
  const transitions: TransitionRow[] = historyRows.map((h) => ({
    id: h.id,
    ticketId: h.ticketId,
    fromStatus: h.fromStatus,
    toStatus: h.toStatus,
    actor: h.actor,
    at: iso(h.at),
    note: clean(h.note),
  }));

  return {
    cycle: summarize(cycleRow, ticketRows),
    steps,
    tickets: groupTransitions(ticketList, transitions),
  };
}
