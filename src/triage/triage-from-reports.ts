import path from "node:path";
import crypto from "node:crypto";
import { readReportDir, aggregateByRule } from "./report-reader.js";
import { classifyIssues } from "./issue-classifier.js";
import { buildTicketPayloads } from "./ticket-builder.js";
import { getTrackerProvider } from "../integrations/tracker/factory.js";
import { LABEL_PREFIX, cycleLabel } from "../lib/config.js";
import { confirmTicketFixed } from "../deploy/deploy-agent.js";
import { logger } from "../lib/logger.js";

const tracker = getTrackerProvider();
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { scanRuns, issues, tickets as ticketsTable } from "../db/schema.js";
import { categorize } from "./categorize.js";

export interface TriageFromReportsResult {
  epicKey: string | null;
  tickets: Array<{
    jiraKey: string | null;
    summary: string;
    ruleId: string;
    issueType: string;
    priority: string;
    impact: string;
    affectedPages: number;
    affectedElements: number;
  }>;
  summary: {
    totalViolationTypes: number;
    totalElements: number;
    pagesScanned: number;
    byIssueType: Record<string, number>;
    byPriority: Record<string, number>;
  };
  dbSync: {
    ticketsCreated: number;
    issuesCreated: number;
  };
}

/** Statuses whose ticket still accepts fresh issues on re-triage. */
const UNRESOLVED_STATUSES: string[] = ["open", "in_progress", "in_review"];
/** Statuses held out of the fix loop; re-triage leaves these tickets untouched. */
const HELD_STATUSES: string[] = ["parked", "flagged"];

type TicketPayload = ReturnType<typeof buildTicketPayloads>[number];

function resultEntry(payload: TicketPayload, jiraKey: string | null): TriageFromReportsResult["tickets"][number] {
  return {
    jiraKey,
    summary: payload.summary,
    ruleId: payload.classified.ruleId,
    issueType: payload.issueType,
    priority: payload.priority,
    impact: payload.classified.impact,
    affectedPages: payload.classified.affectedPages.length,
    affectedElements: payload.classified.totalNodeCount,
  };
}

// Must match the fingerprint formula used when issues are first inserted
// below, so a re-scan's fingerprints can be compared against a ticket's
// originally-recorded issueIds.
function computeFingerprint(ruleId: string, selector: string, pageUrl: string): string {
  return crypto.createHash("sha256").update(`${ruleId}:${selector}:${pageUrl}`).digest("hex");
}

/**
 * Per-ticket verification against the fresh scan. A single cycle's fix
 * branch can resolve several tickets (across several categories) at once, so
 * checking "does this violation category still appear anywhere" isn't
 * precise enough to know which specific ticket actually got fixed. Each
 * ticket already carries the exact issue fingerprints it was created to fix
 * (issueIds → issues.fingerprint) — comparing those against the fresh scan's
 * fingerprints tells us, per ticket, whether it's genuinely resolved.
 *
 * Tickets sit in "in_review" from the moment the developer commits a fix
 * until this check runs (deploy no longer marks them "done" at merge time —
 * see deploy-agent.ts). Only once none of a ticket's original fingerprints
 * reproduce in the live re-scan does it get marked "done"; otherwise it's
 * reopened with just the still-failing issues so the next fix round doesn't
 * re-attack work that's already proven resolved.
 */
async function verifyInReviewTickets(cycleId: string | null, freshFingerprints: Set<string>): Promise<void> {
  const inReviewTickets = await db
    .select()
    .from(ticketsTable)
    .where(
      cycleId
        ? and(eq(ticketsTable.status, "in_review"), eq(ticketsTable.cycleId, cycleId))
        : eq(ticketsTable.status, "in_review"),
    );

  for (const t of inReviewTickets) {
    const ticketIssueIds = (t.issueIds as string[] | null) ?? [];
    const ticketIssues = ticketIssueIds.length > 0
      ? await db.select().from(issues).where(inArray(issues.id, ticketIssueIds))
      : [];
    const stillFailing = ticketIssues.filter((i) => freshFingerprints.has(i.fingerprint));

    if (stillFailing.length === 0) {
      await confirmTicketFixed(t.id);
      for (const i of ticketIssues) {
        await db.update(issues).set({ status: "resolved" }).where(eq(issues.id, i.id));
      }
      logger.info(`triage`, `Verified fixed: ${t.jiraKey ?? t.id} (category "${t.category}") — ${ticketIssues.length} issue(s) no longer reproduce.`);
    } else {
      await db
        .update(ticketsTable)
        .set({ status: "open", issueIds: stillFailing.map((i) => i.id) })
        .where(eq(ticketsTable.id, t.id));
      if (t.jiraKey) {
        try {
          await tracker.transitionTicket(t.jiraKey, "To Do");
        } catch (err) {
          logger.warn(`triage`, `Failed to transition ${t.jiraKey} to To Do: ${(err as Error).message}`);
        }
      }
      logger.info(`triage`, `Not fixed yet: ${t.jiraKey ?? t.id} (category "${t.category}") — ${stillFailing.length}/${ticketIssues.length} issue(s) still reproduce.`);
    }
  }
}

export async function triageFromReports(opts: {
  reportDir?: string;
  cycleId?: string;
  /** Reuse an already-resolved epic (e.g. from a resumed/recovered cycle) instead of deriving one from cycleId. */
  epicKey?: string | null;
  dryRun?: boolean;
}): Promise<TriageFromReportsResult> {
  const reportDir = opts.reportDir ?? path.join(process.cwd(), "a11y-reports");
  // Legacy callers (no cycleId) operate on cycle-less rows only.
  const cycleId: string | null = opts.cycleId ?? null;

  logger.info(`triage`, `Reading reports from ${reportDir}`);
  const pages = readReportDir(reportDir);
  logger.info(`triage`, `Found ${pages.length} page reports`);

  const aggregated = aggregateByRule(pages);
  logger.info(`triage`, `Aggregated into ${aggregated.length} unique violation types`);

  let epicKey: string | null = opts.epicKey ?? null;
  if (!epicKey && opts.cycleId && !opts.dryRun) {
    epicKey = await tracker.ensureEpic(opts.cycleId);
  }

  // Run verification before the "no violations" early-return below — an
  // empty scan is exactly the case where every in-review ticket should be
  // confirmed fixed (zero fingerprints reproduce).
  if (!opts.dryRun) {
    const freshFingerprints = new Set<string>();
    for (const rule of aggregated) {
      for (const page of rule.affectedPages) {
        for (const node of page.nodes) {
          const selector = node.target?.join(" ") ?? "unknown";
          freshFingerprints.add(computeFingerprint(rule.ruleId, selector, page.url));
        }
      }
    }
    await verifyInReviewTickets(cycleId, freshFingerprints);
  }

  if (aggregated.length === 0) {
    logger.info("triage", "No violations found — nothing to triage");
    return {
      epicKey,
      tickets: [],
      summary: { totalViolationTypes: 0, totalElements: 0, pagesScanned: pages.length, byIssueType: {}, byPriority: {} },
      dbSync: { ticketsCreated: 0, issuesCreated: 0 },
    };
  }

  logger.info("triage", "Classifying issues with LLM...");
  const classified = await classifyIssues(aggregated);

  const payloads = buildTicketPayloads(classified, LABEL_PREFIX, pages);

  let syntheticScanRunId: string | null = null;
  if (!opts.dryRun) {
    const [syntheticRun] = await db
      .insert(scanRuns)
      .values({
        targetEnv: "report-import",
        toolVersions: { source: "triage-from-reports", reportDir },
        triggeredBy: "triage-from-reports",
      })
      .returning();
    syntheticScanRunId = syntheticRun.id;
  }

  const resultTickets: TriageFromReportsResult["tickets"] = [];
  const byIssueType: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  let dbTicketsCreated = 0;
  let dbIssuesCreated = 0;

  for (const payload of payloads) {
    byIssueType[payload.issueType] = (byIssueType[payload.issueType] ?? 0) + 1;
    byPriority[payload.priority] = (byPriority[payload.priority] ?? 0) + 1;

    let jiraKey: string | null = null;
    if (!opts.dryRun) {
      const category = categorize(payload.classified.ruleId);

      // Tickets belong to exactly one cycle: one ticket per category per cycle.
      // Tickets from other cycles — open or done, in the DB or in Jira — are
      // never reopened, matched or updated. Legacy callers without a cycleId
      // only match other cycle-less (legacy) rows. Within this cycle the
      // category's ticket is matched in ANY status (the loop re-triages after
      // each merge, so this is what prevents duplicates):
      //   open/in_progress/in_review → merge fresh issues into it;
      //   done (violation resurfaced) → reopen it in place;
      //   parked/flagged → leave it untouched and file nothing.
      // This single lookup drives both the Jira decision and the DB write
      // below so the two cannot disagree.
      const cycleTickets = await db
        .select()
        .from(ticketsTable)
        .where(
          and(
            cycleId ? eq(ticketsTable.cycleId, cycleId) : isNull(ticketsTable.cycleId),
            eq(ticketsTable.category, category),
          ),
        );
      const existingTicket =
        cycleTickets.find((t) => UNRESOLVED_STATUSES.includes(t.status)) ??
        cycleTickets.find((t) => HELD_STATUSES.includes(t.status)) ??
        cycleTickets.find((t) => t.status === "done");

      const labels = cycleId ? [...payload.labels, cycleLabel(cycleId)] : payload.labels;
      const priority = payload.priority as "P1" | "P2" | "P3" | "P4" | undefined;

      if (existingTicket && HELD_STATUSES.includes(existingTicket.status)) {
        // Parked (repeatedly rejected) or flagged for a human: re-filing or
        // re-queuing it would defeat parking. Its issueIds are left as-is too,
        // so nothing about the held ticket changes.
        jiraKey = existingTicket.jiraKey;
        logger.info(`triage`, `Category "${category}" is ${existingTicket.status} in this cycle (${existingTicket.jiraKey ?? existingTicket.id}) — skipped, no new ticket filed`);
        resultTickets.push(resultEntry(payload, jiraKey));
        continue;
      }

      const reopening = existingTicket?.status === "done";
      if (reopening && existingTicket.jiraKey) {
        try {
          await tracker.transitionTicket(existingTicket.jiraKey, "To Do");
        } catch (err) {
          logger.warn(`triage`, `Failed to transition ${existingTicket.jiraKey} to To Do: ${(err as Error).message}`);
        }
      }

      if (existingTicket?.jiraKey) {
        jiraKey = existingTicket.jiraKey;
        try {
          await tracker.updateTicket({ key: jiraKey, summary: payload.summary, description: payload.description, labels, priority });
          logger.info(`triage`, `Updated this cycle's Jira ticket ${jiraKey} for category "${category}" with fresh scan data`);
        } catch (err) {
          logger.warn(`triage`, `Failed to update ${jiraKey}: ${(err as Error).message}`);
        }
      } else {
        // No ticket for this category in this cycle yet (or its Jira create
        // failed earlier) — file a fresh one under the cycle's Epic.
        try {
          jiraKey = await tracker.createTicket({ epicKey, summary: payload.summary, description: payload.description, labels, priority });
          if (jiraKey) {
            logger.info(`triage`, `Created ${jiraKey}: ${payload.summary}`);
          }
        } catch (err) {
          logger.error(`triage`, `Failed to create Jira ticket: ${(err as Error).message}`);
        }
      }

      const issueIds: string[] = [];
      for (const page of payload.classified.affectedPages) {
        for (const node of page.nodes) {
          const selector = node.target?.join(" ") ?? "unknown";
          const fingerprint = computeFingerprint(payload.classified.ruleId, selector, page.url);

          try {
            const [inserted] = await db
              .insert(issues)
              .values({
                scanRunId: syntheticScanRunId!,
                fingerprint,
                wcagRule: payload.classified.ruleId,
                selector,
                pageUrl: page.url,
                severity: payload.classified.impact,
                status: "ticketed",
              })
              .onConflictDoNothing()
              .returning();
            if (inserted) {
              issueIds.push(inserted.id);
              dbIssuesCreated++;
            } else {
              const [existing] = await db
                .select({ id: issues.id })
                .from(issues)
                .where(eq(issues.fingerprint, fingerprint))
                .limit(1);
              if (existing) {
                // Fingerprints are globally unique, so a recurring violation
                // maps to a row created in an earlier cycle (possibly marked
                // resolved). Claiming it for this cycle's ticket makes it
                // outstanding work again.
                await db.update(issues).set({ status: "ticketed" }).where(eq(issues.id, existing.id));
                issueIds.push(existing.id);
                logger.info(`triage`, `Reusing existing issue ${existing.id} for fingerprint ${fingerprint.slice(0, 8)}`);
              }
            }
          } catch (err) {
            logger.warn(`triage`, `Skipped duplicate issue: ${fingerprint.slice(0, 8)}`);
          }
        }
      }

      if (existingTicket && reopening) {
        // Same-cycle done ticket whose violation resurfaced: reopen it with
        // just the fresh issues (the old ones were verified fixed).
        await db
          .update(ticketsTable)
          .set({
            status: "open",
            issueIds,
            epicKey: epicKey ?? existingTicket.epicKey,
            jiraKey: existingTicket.jiraKey ?? jiraKey,
          })
          .where(eq(ticketsTable.id, existingTicket.id));
        logger.info(`triage`, `Reopened this cycle's done ticket ${existingTicket.jiraKey ?? existingTicket.id} for category "${category}" — violation resurfaced (${issueIds.length} issue(s))`);
      } else if (existingTicket) {
        const mergedIds = [...new Set([...((existingTicket.issueIds as string[] | null) ?? []), ...issueIds])];
        await db
          .update(ticketsTable)
          .set({
            issueIds: mergedIds,
            epicKey: epicKey ?? existingTicket.epicKey,
            // Back-fill a Jira key created just now for a row whose earlier create failed.
            jiraKey: existingTicket.jiraKey ?? jiraKey,
          })
          .where(eq(ticketsTable.id, existingTicket.id));
        logger.info(`triage`, `Merged ${issueIds.length} issue(s) into existing ticket ${existingTicket.jiraKey ?? existingTicket.id} (category: ${category}, total: ${mergedIds.length})`);
      } else if (issueIds.length > 0 || jiraKey) {
        await db.insert(ticketsTable).values({
          jiraKey,
          epicKey,
          cycleId,
          category,
          issueIds,
          status: "open",
        });
        dbTicketsCreated++;
        logger.info(`triage`, `Created ticket for "${category}" — jiraKey: ${jiraKey}, issueIds: ${issueIds.length}`);
        if (issueIds.length === 0) {
          logger.warn(`triage`, `⚠ Ticket "${category}" (${jiraKey}) created with 0 issueIds — the developer agent will skip it.`);
        }
      }
    } else {
      logger.info(`triage`, `[dry-run] Would create: ${payload.summary}`);
      logger.info("triage", `         Type: ${payload.issueType} | Priority: ${payload.priority} | Impact: ${payload.classified.impact}`);
      logger.info("triage", `         Pages: ${payload.classified.affectedPages.length} | Elements: ${payload.classified.totalNodeCount}`);
    }

    resultTickets.push(resultEntry(payload, jiraKey));
  }

  const totalElements = aggregated.reduce((sum, a) => sum + a.totalNodeCount, 0);

  return {
    epicKey,
    tickets: resultTickets,
    summary: {
      totalViolationTypes: aggregated.length,
      totalElements,
      pagesScanned: pages.length,
      byIssueType,
      byPriority,
    },
    dbSync: {
      ticketsCreated: dbTicketsCreated,
      issuesCreated: dbIssuesCreated,
    },
  };
}
