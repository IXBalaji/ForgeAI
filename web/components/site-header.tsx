"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { getWarnings, type CheckResult, type DiagnosticsReport } from "@/lib/diagnostics-shared";

const NAV = [
  { href: "/", label: "Dashboard" },
  { href: "/history", label: "History" },
  { href: "/logs", label: "Logs" },
  { href: "/settings", label: "Settings" },
  { href: "/about", label: "About" },
] as const;

function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

/** "Slack not configured" / "SMTP check failed" / "2 optional services need attention". */
export function describeWarnings(warnings: CheckResult[]): string {
  if (warnings.length === 1) {
    const w = warnings[0];
    return `${w.label} ${w.status === "not_configured" ? "not configured" : "check failed"}`;
  }
  return `${warnings.length} optional services need attention`;
}

export function SiteHeader() {
  const pathname = usePathname();
  const [warnings, setWarnings] = useState<CheckResult[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/diagnostics")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { report: DiagnosticsReport | null } | null) => {
        if (!cancelled) setWarnings(getWarnings(data?.report ?? null));
      })
      .catch(() => {
        /* header status is best-effort */
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const onSettings = pathname === "/settings";
  const wide = pathname === "/logs";

  return (
    <header className="site-header">
      <div className={`site-header__inner${wide ? " site-header__inner--wide" : ""}`}>
        <Link href="/" className="site-header__logo">
          Forge<span>AI</span>
        </Link>
        <nav aria-label="Main" className="site-header__nav">
          {NAV.map((item) => {
            const active = isActive(pathname, item.href);
            return (
              <Link key={item.href} href={item.href} className="site-header__link" aria-current={active ? "page" : undefined}>
                {item.label}
              </Link>
            );
          })}
        </nav>
        {warnings.length > 0 && !onSettings ? (
          <div className="site-header__status" role="status">
            <span className="dot dot--warning" aria-hidden="true" />
            {describeWarnings(warnings)} ·{" "}
            <Link href="/settings#integrations">Fix</Link>
          </div>
        ) : null}
      </div>
    </header>
  );
}
