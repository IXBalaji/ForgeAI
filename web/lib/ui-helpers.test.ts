import { describe, expect, it } from "vitest";
import { addEmails, isValidEmail, parseEmails } from "./emails";
import { fmtDayHeadingUtc, fmtElapsed, fmtOffset, fmtTimeUtc, shortId } from "./format";
import { distinctAgents, filterEntries, parseCycleLog } from "./log-parse";
import { describeActivity, parseLogLine, trackerStates } from "./live-run";
import { buildActivity, cycleHeadline, findLongCycles, PIPELINE_STAGES, STAGES_BY_MODE, summarizeStages, ticketProgress } from "./cycle-stages";
import { healthRows, outcomeSentence, stageBar } from "./dashboard";
import type { CycleSummary, StepRow, TicketHistory } from "./history-types";

const T0 = Date.parse("2026-12-02T13:06:09Z");
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

const step = (id: string, node: string, over: Partial<StepRow> = {}): StepRow => ({
  id,
  cycleId: "c",
  agent: "orchestrator",
  node,
  ticketId: null,
  jiraKey: null,
  status: "success",
  attempt: 1,
  startedAt: iso(0),
  endedAt: iso(10),
  errorCategory: null,
  errorMessage: null,
  requestId: null,
  model: null,
  inputTokens: null,
  outputTokens: null,
  branch: null,
  ...over,
});

const cycle = (over: Partial<CycleSummary> = {}): CycleSummary => ({
  id: "b858f771-d4f0-4f01-806c-ee4693040c48",
  cycleNumber: 1,
  mode: "full",
  startedAt: iso(0),
  endedAt: iso(699),
  state: "completed",
  epicKey: "E-1",
  ticketCounts: { done: 3 },
  ticketTotal: 3,
  failure: null,
  ...over,
});

const ticket = (key: string, status = "done", transitions: TicketHistory["transitions"] = []): TicketHistory => ({
  ticket: { id: key, jiraKey: key, epicKey: "E-1", category: "alt", status, createdAt: iso(1), issueCount: 1 },
  transitions,
});

describe("format", () => {
  it("shortens ids and formats UTC times", () => {
    expect(shortId("b858f771-d4f0-4f01-806c-ee4693040c48")).toBe("b858f771");
    expect(fmtTimeUtc("2026-12-02T13:06:09Z")).toBe("13:06:09");
    expect(fmtDayHeadingUtc("2026-12-02T13:06:09Z")).toBe("Wed, 2 Dec 2026");
    expect(fmtTimeUtc("nope")).toBe("—");
  });
  it("formats offsets and timers", () => {
    expect(fmtOffset(227_000)).toBe("+3:47");
    expect(fmtOffset(3_725_000)).toBe("+1:02:05");
    expect(fmtElapsed(142_000)).toBe("2:22");
  });
});

describe("emails", () => {
  it("validates and parses", () => {
    expect(isValidEmail("a@x.com")).toBe(true);
    expect(isValidEmail("a@x")).toBe(false);
    expect(parseEmails("a@x.com, b@x.com,")).toEqual(["a@x.com", "b@x.com"]);
  });
  it("adds valid addresses once and reports invalid ones", () => {
    expect(addEmails(["a@x.com"], "A@x.com, b@x.com bad")).toEqual({ next: ["a@x.com", "b@x.com"], invalid: ["bad"] });
  });
});

describe("log-parse", () => {
  const text = [
    "[2026-12-03T05:35:49.027Z] [INFO] [orchestrate] Starting",
    "[2026-12-03T05:35:50.000Z] [ERROR] [developer] boom",
    "  at stack line",
    "[2026-12-03T05:35:51.000Z] [WARN] no tag here",
  ].join("\n");
  it("parses entries and folds continuation lines", () => {
    const e = parseCycleLog(text);
    expect(e).toHaveLength(3);
    expect(e[1]).toMatchObject({ level: "ERROR", agent: "developer" });
    expect(e[1].message).toContain("at stack line");
    expect(e[2].agent).toBe("system");
  });
  it("filters by agent, errors and query", () => {
    const e = parseCycleLog(text);
    expect(distinctAgents(e)).toEqual(["orchestrate", "developer", "system"]);
    expect(filterEntries(e, { agent: null, errorsOnly: true, query: "" })).toHaveLength(1);
    expect(filterEntries(e, { agent: "orchestrate", errorsOnly: false, query: "start" })).toHaveLength(1);
  });
});

describe("live-run", () => {
  it("describes activity in plain words", () => {
    expect(describeActivity("fix", "Fixing ticket 1/3: abc")).toBe("Fixing ticket 1 of 3");
    expect(describeActivity("scan", null)).toBe("Scanning the site");
    expect(describeActivity("review", "Reviewer verdict")).toBe("Reviewer is deciding");
  });
  it("parses tagged log lines", () => {
    expect(parseLogLine("[developer] ── SDK agent starting ──")).toEqual({ tag: "developer", message: "── SDK agent starting ──", isError: false });
    expect(parseLogLine("[2026-12-03T05:35:50.000Z] [ERROR] [developer] boom")).toMatchObject({ tag: "developer", isError: true });
    expect(parseLogLine("{ raw }")).toBeNull();
  });
  it("marks skipped stages for shallow modes", () => {
    const s = trackerStates(PIPELINE_STAGES, STAGES_BY_MODE.triage, "triage", { failed: false, allDone: false });
    expect(s.slice(0, 3)).toEqual(["done", "current", "skipped"]);
    expect(trackerStates(PIPELINE_STAGES, STAGES_BY_MODE.full, "fix", { failed: true, allDone: false })[2]).toBe("failed");
    expect(trackerStates(PIPELINE_STAGES, STAGES_BY_MODE.scan, "scan", { failed: false, allDone: true })[0]).toBe("done");
  });
});

describe("cycle-stages", () => {
  it("summarizes stages: durations, the verify pass, recovered failures and idle stages", () => {
    const steps = [
      step("1", "scan", { agent: "scan", startedAt: iso(0), endedAt: iso(100) }),
      step("2", "triage", { agent: "triage", startedAt: iso(100), endedAt: iso(109) }),
      step("3", "fixNext", { agent: "developer", ticketId: "t1", status: "failed", startedAt: iso(110), endedAt: iso(120) }),
      step("4", "fixNext", { agent: "developer", ticketId: "t1", startedAt: iso(121), endedAt: iso(200) }),
      step("5", "mergeBranch", { agent: "deploy", startedAt: iso(300), endedAt: iso(316) }),
      step("6", "scan", { agent: "scan", startedAt: iso(320), endedAt: iso(400) }),
    ];
    const out = summarizeStages("full", steps, 3, null);
    expect(out).toHaveLength(9);
    const by = Object.fromEntries(out.map((s) => [s.stage, s]));
    expect(by.scan.durationMs).toBe(100_000);
    expect(by.triage.result).toBe("3 tickets");
    expect(by.fix.state).toBe("done"); // the failure was recovered by a later success
    expect(by.fix.result).toBe("1 ticket fixed");
    expect(by.verify.durationMs).toBe(80_000);
    expect(by.release.state).toBe("idle");
  });
  it("builds key activity events with failures and completion", () => {
    const steps = [
      step("1", "scan", { agent: "scan", startedAt: iso(0), endedAt: iso(50) }),
      step("2", "fixNext", { agent: "developer", ticketId: "t1", jiraKey: "A-1", status: "failed", startedAt: iso(60), endedAt: iso(70) }),
      step("3", "fixNext", { agent: "developer", ticketId: "t1", jiraKey: "A-1", startedAt: iso(71), endedAt: iso(90) }),
    ];
    const t = [ticket("A-1", "done", [{ id: "x", ticketId: "A-1", fromStatus: "in_review", toStatus: "done", actor: "r", at: iso(95), note: null }])];
    const ev = buildActivity(cycle(), steps, t);
    expect(ev.map((e) => e.id)).toContain("end");
    const fail = ev.find((e) => e.tone === "warn");
    expect(fail?.title).toContain("retried automatically");
    expect(fail?.stepId).toBe("2");
    expect(ev.find((e) => e.id === "tickets-done")?.title).toBe("1 ticket moved to Done");
    expect([...ev].sort((a, b) => a.atMs - b.atMs)).toEqual(ev);
  });
  it("writes the headline as the outcome", () => {
    const tickets = [ticket("A-1"), ticket("A-2"), ticket("A-3", "open")];
    expect(cycleHeadline(cycle(), tickets)).toBe("Fixed 2 of 3 accessibility issues in 11m 39s");
    const failure = { node: "fixNext", category: null, message: null, requestId: null, failedAt: null };
    expect(cycleHeadline(cycle({ state: "failed", failure }), [])).toContain("Failed at fixNext");
    expect(cycleHeadline(cycle({ mode: "scan" }), [])).toBe("Scan report completed in 11m 39s");
  });
  it("maps ticket status to progress segments", () => {
    expect(ticketProgress("in_review")).toEqual({ filled: 3, attention: false });
    expect(ticketProgress("parked")).toEqual({ filled: 3, attention: true });
  });
  it("flags cycles that ran over 2h or 10x the median", () => {
    const quick = (id: string) => ({ id, startedAt: iso(0), endedAt: iso(600) });
    const stuck = { id: "s", startedAt: iso(0), endedAt: iso(3 * 3600) };
    expect(findLongCycles([quick("a"), quick("b"), stuck]).map((c) => c.id)).toEqual(["s"]);
    expect(findLongCycles([quick("a"), { id: "r", startedAt: iso(0), endedAt: null }])).toEqual([]);
  });
});

describe("dashboard", () => {
  it("phrases the last cycle outcome", () => {
    expect(outcomeSentence(cycle())).toBe("Fixed 3 of 3 tickets in 11m 39s");
    expect(outcomeSentence(cycle({ ticketTotal: 0, ticketCounts: {} }))).toBe("Completed in 11m 39s — no tickets needed");
  });
  it("groups healthy services and lists unhealthy ones with an action", () => {
    const r = (id: string, label: string, severity: "critical" | "optional", status: "ok" | "failed" | "not_configured") =>
      ({ id, label, severity, status, message: "", durationMs: 0, ranAt: "" }) as never;
    const rows = healthRows([r("jira", "Jira", "critical", "ok"), r("github", "GitHub", "critical", "ok"), r("smtp", "SMTP", "optional", "ok"), r("slack", "Slack", "optional", "not_configured")]);
    expect(rows.map((x) => [x.text, x.tone, x.action ?? x.caption])).toEqual([
      ["Jira, GitHub", "ok", "Critical · OK"],
      ["SMTP", "ok", "Optional · OK"],
      ["Slack", "warning", "Connect"],
    ]);
  });
  it("computes the stage bar for a mode", () => {
    expect(stageBar("full", "fix")).toEqual({ current: 3, total: 9 });
    expect(stageBar("scan", "scan")).toEqual({ current: 1, total: 1 });
  });
});
