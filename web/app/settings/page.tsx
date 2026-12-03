"use client";

import { useEffect, useState } from "react";
import { EmailReportsCard } from "@/components/email-reports-card";
import { IntegrationsCard } from "@/components/integrations-card";
import { PageHeader } from "@/components/ui";

const SECTIONS = [
  { id: "integrations", label: "Integrations" },
  { id: "mail", label: "Email reports" },
] as const;

export default function SettingsPage() {
  const [active, setActive] = useState<string>("integrations");

  // Highlight the section named in the URL hash (the header "Fix" link lands on #integrations).
  useEffect(() => {
    const sync = () => {
      const hash = window.location.hash.replace("#", "");
      if (SECTIONS.some((s) => s.id === hash)) setActive(hash);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  return (
    <main className="page">
      <PageHeader title="Settings" subtitle="Connected services and who gets cycle reports." />
      <div className="split split--settings">
        <nav aria-label="Settings sections" className="subnav">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`} className={`subnav__link${active === s.id ? " subnav__link--active" : ""}`} aria-current={active === s.id ? "location" : undefined} onClick={() => setActive(s.id)}>
              {s.label}
            </a>
          ))}
        </nav>
        <div className="stack stack--lg">
          <IntegrationsCard />
          <EmailReportsCard />
        </div>
      </div>
    </main>
  );
}
