"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  formatResultLine,
  getWarnings,
  type DiagnosticsReport,
} from "@/lib/diagnostics-shared";

export function DiagnosticsBanner() {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/diagnostics")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { report: DiagnosticsReport | null } | null) => {
        if (!cancelled) setReport(data?.report ?? null);
      })
      .catch(() => {
        /* banner is best-effort */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const warnings = getWarnings(report);
  if (warnings.length === 0) return null;

  return (
    <div className="diagnostics-banner" role="status">
      <span className="diagnostics-banner__icon" aria-hidden="true">
        ⚠
      </span>
      <div className="diagnostics-banner__body">
        <strong>Optional services need attention</strong>
        <ul>
          {warnings.map((w) => (
            <li key={w.id}>{formatResultLine(w)}</li>
          ))}
        </ul>
        <Link href="/settings" className="diagnostics-banner__link">
          Review diagnostics in Settings
        </Link>
      </div>
    </div>
  );
}
