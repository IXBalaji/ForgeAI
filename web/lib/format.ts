/**
 * Display formatting shared by every page. Times are shown in UTC everywhere
 * (pages carry a "Times are UTC" note) so the same cycle reads the same on
 * every screen and in every time zone.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad = (n: number) => String(n).padStart(2, "0");

/** First 8 characters of an id (cycle UUIDs are shown short; the full id is a tooltip/copy action). */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

function parts(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

/** "13:06:09" */
export function fmtTimeUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` : "—";
}

/** "13:06" */
export function fmtClockUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : "—";
}

/** "2 Dec" */
export function fmtDayMonthUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : "—";
}

/** "2 Dec · 13:06" */
export function fmtShortWhenUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${fmtDayMonthUtc(iso)} · ${fmtClockUtc(iso)}` : "—";
}

/** "2 Dec 2026, 13:06 UTC" */
export function fmtDateTimeUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${fmtClockUtc(iso)} UTC` : "—";
}

/** "Wed, 2 Dec 2026" — also the grouping key for the history list. */
export function fmtDayHeadingUtc(iso: string): string {
  const d = parts(iso);
  return d ? `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : "Unknown date";
}

/** "+3:47" — offset from a start time, for activity timelines. */
export function fmtOffset(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `+${h}:${pad(m)}:${pad(s)}` : `+${m}:${pad(s)}`;
}

/** "2:22" or "1:02:03" — a running timer. */
export function fmtElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** "Fixed 3 of 3 …" helpers: plural suffix. */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
