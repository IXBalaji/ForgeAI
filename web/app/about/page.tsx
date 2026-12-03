import type { Metadata } from "next";
import Link from "next/link";
import { getCycleHistory, listCycles } from "@/lib/history";
import type { CycleHistory } from "@/lib/history-types";
import { lastFullCycle } from "@/lib/dashboard";
import { cycleHeadline, PIPELINE_STAGES, STAGE_NAME } from "@/lib/cycle-stages";
import { fmtDayMonthUtc } from "@/lib/format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "About — ForgeAI",
  description: "Learn how ForgeAI autonomously detects and fixes WCAG accessibility violations using AI agents.",
};

/** One entry per canonical pipeline stage (the same nine names as Live run and Cycle detail). */
const STAGE_COPY: Record<(typeof PIPELINE_STAGES)[number], string> = {
  scan: "Playwright audits your live app for WCAG 2.1 AA issues — alt text, contrast, ARIA and keyboard gaps.",
  triage: "Violations are ranked by severity and impact, then filed as tickets with repro steps and guidance.",
  fix: "Developer agents find the offending source and write targeted fixes, from alt attributes to screen-reader markup.",
  review: "An independent reviewer checks every fix for correctness, compliance, code quality and regressions.",
  autofix: "If a build breaks or the reviewer asks for changes, a fix agent addresses the feedback and tries again.",
  deploy: "Approved fixes are committed, pushed and merged into your QA branch for testing and sign-off.",
  cleanup: "Working branches are tidied up so each pass starts from a clean state.",
  verify: "The site is scanned again to confirm the violations are gone before anything is marked done.",
  release: "Tickets are resolved, reports generated, and the cycle is ready to repeat for continuous compliance.",
};

const CAPABILITIES = [
  { title: "WCAG 2.1 AA coverage", description: "Alt text, contrast, ARIA usage, form labels, keyboard traps and more." },
  { title: "Context-aware code fixes", description: "Agents read your codebase structure instead of applying generic templates." },
  { title: "Automated code review", description: "Every fix passes an independent reviewer for correctness and quality." },
  { title: "Continuous remediation", description: "Run on every sprint or deploy so accessibility debt never ships." },
  { title: "Full audit trail", description: "Every scan, ticket, fix, verdict and deploy is timestamped for compliance reports." },
  { title: "Zero configuration", description: "Point it at your app URL and repository; branching, fixing and merging are handled." },
];

const AUDIENCES = [
  { title: "Enterprise compliance", description: "Meet ADA, Section 508 and EAA requirements across your portfolio without slowing your team." },
  { title: "Accessibility debt reduction", description: "Work through hundreds of existing violations while your team ships features." },
  { title: "CI/CD integration", description: "Run remediation inside your deployment workflow and catch issues before production." },
];

/** The latest completed full cycle, for the proof card. Null when there is none or the database is unreachable. */
async function loadProof(): Promise<CycleHistory | null> {
  try {
    const last = lastFullCycle(await listCycles(50));
    return last ? await getCycleHistory(last.id) : null;
  } catch {
    return null;
  }
}

export default async function AboutPage() {
  const proof = await loadProof();

  return (
    <main className="page page--about">
      <section className="about-hero">
        <div className="about-hero__text">
          <span className="eyebrow-mono">WCAG 2.1 AA · autonomous remediation</span>
          <h1>Accessibility fixes that ship themselves</h1>
          <p className="lead">ForgeAI detects WCAG violations, writes AI-powered fixes, reviews them and deploys — without manual intervention.</p>
          <div className="btn-row">
            <Link href="/" className="btn btn--primary btn--xl">
              Launch dashboard
            </Link>
            <a href="#how" className="btn btn--secondary btn--xl">
              See how it works
            </a>
          </div>
        </div>
        {proof ? (
          <aside className="card proof-card" aria-label="A real cycle">
            <div className="eyebrow">A real cycle · {fmtDayMonthUtc(proof.cycle.startedAt)}</div>
            <div className="proof-card__headline">{cycleHeadline(proof.cycle, proof.tickets)}</div>
            {proof.tickets.length > 0 ? (
              <ul className="proof-card__list">
                {proof.tickets.slice(0, 5).map((t) => (
                  <li key={t.ticket.id}>
                    <span>{t.ticket.category}</span>
                    <span className={`proof-card__status${t.ticket.status === "done" ? " text-success" : ""}`}>{t.ticket.status.replace("_", " ").toUpperCase()}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            <Link href={`/history/${encodeURIComponent(proof.cycle.id)}`} className="card__cta">
              View this cycle →
            </Link>
          </aside>
        ) : null}
      </section>

      <section className="about-two">
        <div className="about-block">
          <span className="eyebrow-mono">THE PROBLEM</span>
          <h2>Compliance falls behind the codebase</h2>
          <p className="prose">
            Web accessibility violations affect over 1 billion people. Manual remediation is slow, expensive and hard to maintain across fast-moving codebases — teams fall behind not because they don&apos;t care,
            but because the volume of work outpaces developer time.
          </p>
        </div>
        <div className="about-block">
          <span className="eyebrow-mono">THE SOLUTION</span>
          <h2>One autonomous run, end to end</h2>
          <p className="prose">
            AI agents scan your application, create a ticket for every violation, write targeted fixes, review each other&apos;s work and deploy approved changes — replacing the manual classify-fix-review loop.
          </p>
        </div>
      </section>

      <section id="how" className="about-section">
        <div className="about-section__intro">
          <h2>How it works</h2>
          <p className="prose">{PIPELINE_STAGES.length} stages, fully automated. Each feeds the next, closing the loop.</p>
        </div>
        <ol className="step-grid">
          {PIPELINE_STAGES.map((stage, i) => (
            <li key={stage} className="card step-card">
              <span className="eyebrow-mono">{String(i + 1).padStart(2, "0")}</span>
              <span className="step-card__title">{STAGE_NAME[stage]}</span>
              <span className="step-card__desc">{STAGE_COPY[stage]}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className="about-section">
        <h2>Key capabilities</h2>
        <ul className="cap-grid">
          {CAPABILITIES.map((c) => (
            <li key={c.title} className="cap">
              <span className="cap__title">{c.title}</span>
              <span className="step-card__desc">{c.description}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="about-section">
        <h2>Built for</h2>
        <ul className="audience-grid">
          {AUDIENCES.map((a) => (
            <li key={a.title} className="card step-card">
              <span className="step-card__title">{a.title}</span>
              <span className="step-card__desc">{a.description}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="cta-band">
        <div className="cta-band__text">
          <h2>Ready to automate accessibility?</h2>
          <p>Start your first remediation cycle and watch it run.</p>
        </div>
        <Link href="/" className="btn btn--inverse btn--xl">
          Go to dashboard
        </Link>
      </section>
    </main>
  );
}
