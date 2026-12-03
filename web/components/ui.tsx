import type { ReactNode } from "react";
import type { CycleState } from "@/lib/cycle-state";
import { MODE_LABEL } from "@/lib/results-constants";
import { shortId } from "@/lib/format";
import type { RunMode } from "@/lib/types";

/** Simple 2px-stroke line icons (Lucide-style paths). All decorative: callers label the control. */
type IconName = "check" | "arrow-right" | "chevron-left" | "chevron-right" | "chevron-down" | "search" | "download" | "refresh" | "clock" | "x" | "alert";

const PATHS: Record<IconName, ReactNode> = {
  check: <path d="M5 12l5 5L20 7" />,
  "arrow-right": <path d="M5 12h14M13 6l6 6-6 6" />,
  "chevron-left": <path d="M15 18l-6-6 6-6" />,
  "chevron-right": <path d="M9 6l6 6-6 6" />,
  "chevron-down": <path d="M6 9l6 6 6-6" />,
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M21 21l-4.3-4.3" />
    </>
  ),
  download: <path d="M12 3v12M7 10l5 5 5-5M5 21h14" />,
  refresh: <path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  x: <path d="M6 6l12 12M18 6L6 18" />,
  alert: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v5M12 16h.01" />
    </>
  ),
};

export function Icon({ name, size = 16, strokeWidth = 2 }: { name: IconName; size?: number; strokeWidth?: number }) {
  return (
    <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round">
      {PATHS[name]}
    </svg>
  );
}

/** First 8 characters of an id in mono; the full id is the tooltip. */
export function ShortId({ id, className }: { id: string; className?: string }) {
  return (
    <span className={`mono${className ? ` ${className}` : ""}`} title={id}>
      {shortId(id)}
    </span>
  );
}

const MODE_TONE: Record<string, string> = { full: "full", scan: "scan", triage: "triage" };

/** Mode tag. Uses the same labels as the start form so History, Logs and Dashboard agree. */
export function ModeTag({ mode }: { mode: string }) {
  const label = MODE_LABEL[mode as RunMode] ?? mode;
  return <span className={`mode-tag mode-tag--${MODE_TONE[mode] ?? "full"}`}>{label}</span>;
}

const STATE_TEXT: Record<CycleState, string> = { running: "Running", completed: "Completed", failed: "Failed", abandoned: "Abandoned" };

/**
 * Cycle state as text plus an icon/dot — never colour alone.
 * Class names keep the `state-badge--<state>` contract used by the render tests.
 */
export function StateBadge({ state, variant = "inline" }: { state: CycleState; variant?: "inline" | "pill" }) {
  return (
    <span className={`state-badge state-badge--${state} state-badge--${variant}`}>
      {state === "completed" ? <Icon name="check" size={14} strokeWidth={2.5} /> : null}
      {state === "running" ? <span className="dot dot--accent dot--pulse" aria-hidden="true" /> : null}
      {state === "failed" ? <Icon name="x" size={14} strokeWidth={2.5} /> : null}
      {STATE_TEXT[state]}
    </span>
  );
}

/** A row of equal segments; `filled` of `total` are lit. */
export function SegmentBar({ filled, total, label, tone = "accent" }: { filled: number; total: number; label: string; tone?: "accent" | "success" | "warning" }) {
  return (
    <div className="segbar" role="img" aria-label={label}>
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={`segbar__seg${i < filled ? ` segbar__seg--${tone}` : ""}`} />
      ))}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div className="page-head__text">
        <h1>{title}</h1>
        {subtitle ? <p>{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-head__actions">{actions}</div> : null}
    </div>
  );
}
