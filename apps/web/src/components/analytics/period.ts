import type { AnalyticsFilter, PeriodPreset } from "./types";

/** Local calendar date as YYYY-MM-DD (not UTC: the user's «today»). */
export function isoDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function shiftDays(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return isoDay(new Date(year, month - 1, date + days));
}

/** Parses YYYY-MM-DD as a local date (no timezone shift). */
export function parseDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date);
}

export const PRESETS: readonly PeriodPreset[] = ["7", "30", "90", "365", "custom"];
export const MAX_RANGE_DAYS = 366;

/** Inclusive period of a preset ending today; «custom» uses the entered dates. */
export function periodOf(filter: Pick<AnalyticsFilter, "preset" | "from" | "to">, today: Date = new Date()): { from: string; to: string } {
  if (filter.preset === "custom") return { from: filter.from, to: filter.to };
  const to = isoDay(today);
  return { from: shiftDays(to, 1 - Number(filter.preset)), to };
}

/** A custom range is valid when both dates are set, ordered and at most a year long. */
export function validRange(from: string, to: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return false;
  const days = Math.round((parseDay(to).getTime() - parseDay(from).getTime()) / 86_400_000) + 1;
  return days >= 1 && days <= MAX_RANGE_DAYS;
}

/** Query string of GET /reports/overview for the filter (timezone of this browser). */
export function overviewQuery(filter: AnalyticsFilter, today: Date = new Date()): string {
  const { from, to } = periodOf(filter, today);
  const params = new URLSearchParams({
    date_from: from,
    date_to: to,
    utc_offset_minutes: String(-today.getTimezoneOffset()),
  });
  if (filter.examId) params.set("exam_id", filter.examId);
  if (filter.groupId) params.set("group_id", filter.groupId);
  return params.toString();
}
