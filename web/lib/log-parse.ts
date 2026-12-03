/** Parses the orchestrator's cycle.log into rows for the Logs page (pure). */

export type LogLevel = "INFO" | "WARN" | "ERROR" | "DEBUG";

export interface LogEntry {
  /** ISO timestamp, "" when the line had none. */
  at: string;
  level: LogLevel;
  agent: string;
  message: string;
}

// "[2026-12-03T05:35:49.027Z] [INFO] [orchestrate] message"
const ENTRY_RE = /^\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s*\[(INFO|WARN|ERROR|DEBUG)\]\s*(?:\[([^\]]+)\]\s?)?(.*)$/;

/**
 * Lines that do not start with a timestamp (stack traces, multi-line dumps)
 * belong to the entry above them, so they are folded into its message.
 */
export function parseCycleLog(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    const m = raw.match(ENTRY_RE);
    if (m) {
      entries.push({ at: m[1], level: m[2] as LogLevel, agent: (m[3] ?? "system").toLowerCase(), message: m[4] });
    } else if (entries.length > 0) {
      entries[entries.length - 1].message += `\n${raw}`;
    } else {
      entries.push({ at: "", level: "INFO", agent: "system", message: raw });
    }
  }
  return entries;
}

export function filterEntries(entries: LogEntry[], opts: { agent: string | null; errorsOnly: boolean; query: string }): LogEntry[] {
  const q = opts.query.trim().toLowerCase();
  return entries.filter((e) => {
    if (opts.agent && e.agent !== opts.agent) return false;
    if (opts.errorsOnly && e.level !== "ERROR") return false;
    if (q && !e.message.toLowerCase().includes(q) && !e.agent.includes(q)) return false;
    return true;
  });
}

/** Agent names in first-seen order. */
export function distinctAgents(entries: LogEntry[]): string[] {
  return [...new Set(entries.map((e) => e.agent))];
}
