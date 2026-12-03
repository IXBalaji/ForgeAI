import type { StepRow } from "@/lib/history-types";
import { formatDuration, layoutSteps, stepLabel, truncate } from "@/lib/history-layout";

/** Status is never conveyed by colour alone: every status has a glyph, a text label and a border style. */
export const STEP_STATUS_GLYPH: Record<string, string> = {
  success: "✓",
  failed: "✕",
  retried: "↻",
  running: "…",
  skipped: "–",
};

const ROW_PX = 30;
const BAR_PX_MIN_TOTAL = 720;
const BAR_PX_PER_STEP = 14;

interface CycleSwimlaneProps {
  steps: StepRow[];
  /** True while the cycle is running: running bars extend to `now`. */
  live: boolean;
  now: number | null;
  selectedId: string | null;
  onSelect: (stepId: string) => void;
}

/** One lane per agent on a shared time axis; each step is a keyboard-operable button. */
export function CycleSwimlane({ steps, live, now, selectedId, onSelect }: CycleSwimlaneProps) {
  if (steps.length === 0) {
    return <p className="muted-text">No step data was recorded for this cycle.</p>;
  }
  const layout = layoutSteps(steps, { live, now });
  const byId = new Map(steps.map((s) => [s.id, s]));
  const ticks = layout.ticks;
  const minWidth = Math.max(BAR_PX_MIN_TOTAL, steps.length * BAR_PX_PER_STEP);

  return (
    <div className="swimlane" role="group" aria-label="Agent steps on a shared time axis, one lane per agent">
      <div className="swimlane__scroll">
        <div className="swimlane__canvas" style={{ minWidth }}>
          <div className="swimlane__axis" aria-hidden="true">
            <span className="swimlane__lane-label" />
            <div className="swimlane__track swimlane__track--axis">
              {layout.breaks.map((br) => (
                <span key={br.leftPct} className="swimlane__break-label" style={{ left: `${br.leftPct}%`, width: `${br.widthPct}%` }}>
                  {br.label}
                </span>
              ))}
              {ticks.map((t) => (
                <span key={t.pct} className="swimlane__tick" style={{ left: `${t.pct}%` }}>
                  {t.label}
                </span>
              ))}
            </div>
          </div>
          {layout.lanes.map((lane) => (
            <div className="swimlane__lane" key={lane.agent} role="group" aria-label={`${lane.agent} lane`}>
              <span className="swimlane__lane-label">{lane.agent}</span>
              <div className="swimlane__track" style={{ height: lane.rows * ROW_PX + 4 }}>
                {layout.breaks.map((br) => (
                  <span
                    key={br.leftPct}
                    className="swimlane__break"
                    style={{ left: `${br.leftPct}%`, width: `${br.widthPct}%` }}
                    aria-hidden="true"
                  />
                ))}
                {layout.bars
                  .filter((b) => b.agent === lane.agent)
                  .map((bar) => {
                    const step = byId.get(bar.stepId)!;
                    const label = stepLabel(step, now);
                    const err = step.errorMessage ? ` — ${truncate(step.errorMessage, 160)}` : "";
                    const selected = selectedId === step.id;
                    return (
                      <button
                        key={step.id}
                        id={`step-bar-${step.id}`}
                        type="button"
                        className={`step-bar step-bar--${step.status}${bar.open ? " step-bar--open" : ""}${selected ? " step-bar--selected" : ""}`}
                        style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%`, top: bar.row * ROW_PX + 2, height: ROW_PX - 4 }}
                        aria-label={label}
                        aria-pressed={selected}
                        title={`${label}${err}`}
                        onClick={() => onSelect(step.id)}
                      >
                        <span aria-hidden="true">{STEP_STATUS_GLYPH[step.status] ?? "?"} </span>
                        <span className="step-bar__text" aria-hidden="true">
                          {step.node}
                          {step.jiraKey ? ` ${step.jiraKey}` : ""}
                          {step.attempt > 1 ? ` #${step.attempt}` : ""}
                        </span>
                      </button>
                    );
                  })}
              </div>
            </div>
          ))}
        </div>
      </div>
      {layout.breaks.length > 0 ? (
        <p className="muted" role="note">
          <small>
            Long idle gaps are collapsed into a dashed break:{" "}
            {layout.breaks.map((b) => b.label).join(", ")}. The axis labels show elapsed wall-clock time.
          </small>
        </p>
      ) : null}
      <ul className="swimlane__legend" aria-label="Legend">
        <li><span className="step-bar step-bar--success step-bar--legend" aria-hidden="true">✓</span> success</li>
        <li><span className="step-bar step-bar--failed step-bar--legend" aria-hidden="true">✕</span> failed</li>
        <li><span className="step-bar step-bar--retried step-bar--legend" aria-hidden="true">↻</span> retried</li>
        <li><span className="step-bar step-bar--running step-bar--legend" aria-hidden="true">…</span> running</li>
        <li><span className="step-bar step-bar--skipped step-bar--legend" aria-hidden="true">–</span> skipped</li>
        <li className="muted-text">Total span {formatDuration(layout.totalMs)}</li>
      </ul>
    </div>
  );
}
