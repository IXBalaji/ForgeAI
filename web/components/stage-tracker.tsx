import { Icon } from "./ui";
import { PIPELINE_STAGES, STAGES_BY_MODE, STAGE_NAME } from "@/lib/cycle-stages";
import { trackerStates, type TrackerState } from "@/lib/live-run";
import type { RunMode, Stage } from "@/lib/types";

const NOTE: Record<TrackerState, string> = {
  done: "Done",
  current: "In progress",
  waiting: "Waiting",
  skipped: "Skipped",
  failed: "Failed",
};

interface StageTrackerProps {
  mode: RunMode;
  currentStage: Stage;
  failed: boolean;
  /** Every stage the mode runs is finished (completed run). */
  allDone?: boolean;
}

/** The 9 canonical pipeline stages in one wrapping row: done / current / waiting / skipped. */
export function StageTracker({ mode, currentStage, failed, allDone = false }: StageTrackerProps) {
  const states = trackerStates(PIPELINE_STAGES, STAGES_BY_MODE[mode], currentStage, { failed, allDone });
  return (
    <section className="card tracker" aria-label="Pipeline stages">
      <ol className="tracker__list">
        {PIPELINE_STAGES.map((stage, i) => {
          const state = states[i];
          return (
            <li key={stage} className={`tracker__step tracker__step--${state}`} aria-current={state === "current" ? "step" : undefined}>
              <span className="tracker__badge" aria-hidden="true">
                {state === "done" ? <Icon name="check" size={14} strokeWidth={3} /> : state === "failed" ? <Icon name="x" size={14} strokeWidth={3} /> : i + 1}
              </span>
              <span className="tracker__text">
                <span className="tracker__name">{STAGE_NAME[stage]}</span>
                <span className="tracker__note">{NOTE[state]}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
