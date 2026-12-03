import Link from "next/link";
import { Icon } from "./ui";

interface ErrorPanelProps {
  error: string;
  isStalled?: boolean;
  /** For a stalled run: links to the cycle's history so the cause can be inspected. */
  cycleId?: string;
}

export function ErrorPanel({ error, isStalled, cycleId }: ErrorPanelProps) {
  return (
    <div className="notice notice--danger error-panel" role="alert">
      <Icon name="alert" size={20} />
      <div className="notice__body">
        <h2 className="notice__title">{isStalled ? "Pipeline stalled" : "Something went wrong"}</h2>
        <p>{error}</p>
        {isStalled ? (
          <p className="error-panel__guidance">
            The previous pipeline run did not complete. Check the activity logs and resolve any issues before starting a new run.{" "}
            {cycleId ? <Link href={`/history/${encodeURIComponent(cycleId)}`}>View this cycle</Link> : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}
