import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { tickets, iterationCycles } from "../db/schema.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { logAudit } from "../lib/audit-log.js";
import { logger } from "../lib/logger.js";
import { redactSecrets } from "../observability/sanitize.js";

export type CycleOutcome = "completed" | "failed" | "abandoned";

export interface CloseEpicDetails {
  reason?: string;
  failedNode?: string;
}

const HEADLINE: Record<CycleOutcome, string> = {
  completed: "Cycle completed",
  failed: "Cycle failed",
  abandoned: "Cycle abandoned",
};

function describeKeys(label: string, keys: Array<string | null>): string | null {
  const present = keys.filter((k): k is string => !!k);
  return present.length > 0 ? `${label}: ${present.join(", ")}` : null;
}

/**
 * Closes the cycle's parent Epic with a summary comment. Idempotent (skips when
 * epic_closed_at is set or there is no epic) and never throws: a Jira failure is
 * logged + audited and epic_closed_at stays null so a later call can retry.
 * (Resuming a failed cycle re-opens the Epic and clears epic_closed_at — Task 10.)
 */
export async function closeCycleEpic(
  cycleId: string,
  outcome: CycleOutcome,
  details?: CloseEpicDetails,
): Promise<void> {
  let epicKey: string | null = null;
  try {
    const [cycle] = await db.select().from(iterationCycles).where(eq(iterationCycles.id, cycleId));
    if (!cycle || !cycle.epicKey || cycle.epicClosedAt) return;
    epicKey = cycle.epicKey;

    const rows = await db.select().from(tickets).where(eq(tickets.cycleId, cycleId));
    const by = (s: string) => rows.filter((t) => t.status === s);
    const done = by("done");
    const parked = by("parked");
    const flagged = by("flagged");
    const open = rows.filter((t) => !["done", "parked", "flagged"].includes(t.status));

    const lines = [
      HEADLINE[outcome] + (outcome === "failed" && details?.reason ? `: ${details.reason}` : "."),
      ...(outcome === "failed" && details?.failedNode ? [`Failed step: ${details.failedNode}`] : []),
      `Tickets: ${done.length} done, ${parked.length} parked, ${flagged.length} flagged, ${open.length} open.`,
    ];
    const unresolved = [
      describeKeys("Parked", parked.map((t) => t.jiraKey)),
      describeKeys("Flagged", flagged.map((t) => t.jiraKey)),
      describeKeys("Open", open.map((t) => t.jiraKey)),
    ].filter((l): l is string => !!l);
    if (unresolved.length > 0) lines.push("Unresolved tickets:", ...unresolved.map((l) => `- ${l}`));

    await getTrackerProvider().closeEpic(epicKey, lines.join("\n"));
    await db
      .update(iterationCycles)
      .set({ epicClosedAt: new Date() })
      .where(and(eq(iterationCycles.id, cycleId)));

    await logAudit({
      cycleId,
      action: "epic.closed",
      actor: "orchestrator",
      entityType: "epic",
      entityId: epicKey,
      details: { outcome, done: done.length, parked: parked.length, flagged: flagged.length, open: open.length },
      status: "success",
    });
  } catch (err) {
    const msg = redactSecrets((err as Error)?.message ?? String(err)).slice(0, 300);
    logger.warn("orchestrate", `Failed to close epic ${epicKey ?? "(unknown)"} for cycle ${cycleId}: ${msg}`);
    await logAudit({
      cycleId,
      action: "epic.closed",
      actor: "orchestrator",
      entityType: "epic",
      entityId: epicKey,
      details: { outcome, error: msg },
      status: "failure",
    });
  }
}
