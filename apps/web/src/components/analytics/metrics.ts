import type { RiskBand } from "../../lib/risk";
import type { AnalyticsOverview, FlagDecisions } from "./types";

/**
 * Chip band of the share of attempts with a confirmed violation (shown with the number):
 * 0 % — «ok», under 5 % — «att», under 10 % — «sus», 10 % and more — «vio».
 */
export function violationBand(rate: number): RiskBand {
  if (rate <= 0) return "ok";
  if (rate < 0.05) return "att";
  if (rate < 0.1) return "sus";
  return "vio";
}

export const DECISION_ORDER: readonly (keyof FlagDecisions)[] = ["rejected", "confirmed", "pending", "inconclusive"];

export type Insight =
  | { kind: "rejected"; eventType: string; rejected: number; decided: number }
  | { kind: "pending"; count: number };

/**
 * A data-derived hint only: the flag type most often rejected by people (by count, at least
 * two rejections), otherwise the number of flags still waiting for a decision. No advice.
 */
export function deriveInsight(data: AnalyticsOverview): Insight | null {
  const candidates = data.flag_types
    .filter((row) => row.rejected >= 2)
    .sort((left, right) => right.rejected - left.rejected || left.event_type.localeCompare(right.event_type));
  const top = candidates[0];
  if (top) return { kind: "rejected", eventType: top.event_type, rejected: top.rejected, decided: top.rejected + top.confirmed };
  if (data.decisions.pending > 0) return { kind: "pending", count: data.decisions.pending };
  return null;
}

const FORMULA = /^[=+\-@\t\r]/;

function cell(value: string | number | null): string {
  if (value === null) return "";
  let text = String(value);
  if (typeof value === "string" && FORMULA.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * CSV of the overview exactly as shown (period, KPIs, flag types, weekly series, top risks).
 * `label` translates section and column names; machine values (event types, dates) stay raw.
 */
export function overviewCsv(data: AnalyticsOverview, label: (key: string) => string, eventName: (type: string) => string): string {
  const rows: (string | number | null)[][] = [
    [label("period"), data.date_from, data.date_to],
    [],
    [label("kpi"), label("value"), label("previous")],
    [label("exams"), data.totals.exams_held, data.previous.exams_held],
    [label("attempts"), data.totals.attempts, data.previous.attempts],
    [label("attemptsWithoutTechnical"), data.totals.attempts_without_technical, data.previous.attempts_without_technical],
    [label("trust"), data.totals.trust_average, data.previous.trust_average],
    [label("aiFlags"), data.totals.ai_flags, data.previous.ai_flags],
    [label("violations"), data.totals.confirmed_violations, data.previous.confirmed_violations],
    [label("aiPer100"), data.totals.ai_flags_per_100, data.previous.ai_flags_per_100],
    [label("violationsPer100"), data.totals.violations_per_100, data.previous.violations_per_100],
    [],
    [label("type"), label("eventType"), label("count"), label("confirmed"), label("rejected")],
    ...data.flag_types.map((row) => [eventName(row.event_type), row.event_type, row.count, row.confirmed, row.rejected]),
    [],
    [label("week"), label("attempts"), label("trust"), label("aiPer100"), label("violationsPer100")],
    ...data.weeks.map((week) => [week.week_start, week.attempts, week.trust_average, week.ai_flags_per_100, week.violations_per_100]),
    [],
    [label("exam"), label("group"), label("attempts"), label("violationAttempts"), label("violationRate"), label("trust")],
    ...data.top_risks.map((row) => [row.exam_title, row.group_name, row.attempts, row.violation_attempts, row.violation_rate, row.trust_average]),
  ];
  return "﻿" + rows.map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
