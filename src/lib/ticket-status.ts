import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { tickets, ticketStatusHistory } from "../db/schema.js";
import { logger } from "./logger.js";
import { redactSecrets } from "../observability/sanitize.js";
import type { AgentName } from "../orchestrator/step-tracking.js";

export type TicketStatus = "open" | "in_progress" | "in_review" | "parked" | "flagged" | "done";

/**
 * Updates tickets.status and appends a ticket_status_history row (from -> to,
 * actor, note, owning cycle). The status update always happens; the history
 * read/write is best-effort and only warn-logged. A from === to change is not
 * recorded (extraFields are still applied).
 */
export async function setTicketStatus(
  ticketId: string,
  to: TicketStatus,
  actor: AgentName,
  note?: string,
  extraFields: Partial<typeof tickets.$inferInsert> = {},
): Promise<void> {
  let from: string | null | undefined;
  let cycleId: string | null = null;
  let known = false;
  try {
    const [row] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (row) {
      from = row.status;
      cycleId = row.cycleId ?? null;
      known = true;
    }
  } catch (err) {
    warnHistory(ticketId, err);
  }

  await db.update(tickets).set({ ...extraFields, status: to }).where(eq(tickets.id, ticketId));

  if (!known || from === to) return;
  try {
    await db.insert(ticketStatusHistory).values({
      ticketId,
      cycleId,
      fromStatus: from ?? null,
      toStatus: to,
      actor,
      note: note ?? null,
    });
  } catch (err) {
    warnHistory(ticketId, err);
  }
}

/** Bulk variant: applies setTicketStatus to each id. */
export async function setTicketsStatus(ids: string[], to: TicketStatus, actor: AgentName, note?: string): Promise<void> {
  for (const id of ids) await setTicketStatus(id, to, actor, note);
}

function warnHistory(ticketId: string, err: unknown): void {
  logger.warn("ticket-status", `History for ticket ${ticketId} not recorded: ${redactSecrets((err as Error)?.message ?? String(err)).slice(0, 300)}`);
}
