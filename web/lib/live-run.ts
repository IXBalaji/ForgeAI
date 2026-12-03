/** Pure helpers for the Live run view (DB-free, DOM-free). */
import { STAGE_NAME } from "./cycle-stages";
import type { Stage } from "./types";

/** The current activity in plain words, from the parsed log detail and the stage. */
export function describeActivity(stage: Stage, detail: string | null): string {
  if (detail) {
    const fixing = detail.match(/Fixing ticket (\d+)\/(\d+)/);
    if (fixing) return `Fixing ticket ${fixing[1]} of ${fixing[2]}`;
    const autofix = detail.match(/Autofixing build errors \(retry (\d+)\/(\d+)\)/);
    if (autofix) return `Auto-fixing build errors (retry ${autofix[1]} of ${autofix[2]})`;
    const feedback = detail.match(/Fix Agent addressing review feedback \(retry (\d+)\/(\d+)\)/);
    if (feedback) return `Addressing review feedback (retry ${feedback[1]} of ${feedback[2]})`;
    if (/Running Playwright/.test(detail)) return "Scanning the site";
    if (/Running triage/.test(detail)) return "Classifying issues";
    if (/Pushed branch/.test(detail)) return "Pushing the fix branch";
    if (/Reviewer verdict/.test(detail)) return "Reviewer is deciding";
    if (/Reviewing/.test(detail)) return "Reviewing the fixes";
    if (/Deploying|Merging PR|Created PR|Reusing existing open PR/.test(detail)) return "Deploying approved fixes";
    if (/Running release/.test(detail)) return "Releasing the cycle";
  }
  const byStage: Record<Stage, string> = {
    scan: "Scanning the site",
    triage: "Classifying issues",
    fix: "Fixing tickets",
    review: "Reviewing the fixes",
    autofix: "Auto-fixing build errors",
    deploy: "Deploying approved fixes",
    cleanup: "Cleaning up",
    verify: "Verifying the fixes",
    release: "Releasing the cycle",
    unknown: "Working",
  };
  return byStage[stage] ?? STAGE_NAME.unknown;
}

export interface LogLine {
  tag: string;
  message: string;
  isError: boolean;
}

const LINE_RE = /^(?:\[\d{4}-\d{2}-\d{2}T[^\]]*\]\s*)?(?:\[(INFO|WARN|ERROR|DEBUG)\]\s*)?\[([a-z][a-z0-9_-]*)\]\s?(.*)$/i;

/** "[developer] ── SDK agent starting ──" → { tag: "developer", message: "…" }; null for untagged lines. */
export function parseLogLine(raw: string): LogLine | null {
  const m = raw.trim().match(LINE_RE);
  if (!m) return null;
  const level = (m[1] ?? "").toUpperCase();
  return { tag: m[2].toLowerCase(), message: m[3], isError: level === "ERROR" };
}

/** Which stage's steps are done / current / waiting, for the tracker. */
export type TrackerState = "done" | "current" | "waiting" | "skipped" | "failed";

export function trackerStates(
  all: readonly Exclude<Stage, "unknown">[],
  ran: readonly Exclude<Stage, "unknown">[],
  current: Stage,
  opts: { failed: boolean; allDone: boolean },
): TrackerState[] {
  const idx = ran.indexOf(current as (typeof ran)[number]);
  const currentIndex = Math.max(idx, 0);
  return all.map((stage) => {
    const i = ran.indexOf(stage);
    if (i === -1) return "skipped";
    if (opts.allDone) return "done";
    if (i < currentIndex) return "done";
    if (i === currentIndex) return opts.failed ? "failed" : "current";
    return "waiting";
  });
}
