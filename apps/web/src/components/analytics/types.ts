/** GET /reports/overview (apps/api/app/analytics_api.py). */
export interface OverviewTotals {
  exams_held: number;
  attempts: number;
  attempts_without_technical: number;
  trust_average: number | null;
  trust_sample: number;
  ai_flags: number;
  confirmed_violations: number;
  ai_flags_per_100: number | null;
  violations_per_100: number | null;
}

export interface OverviewWeek {
  week_start: string;
  exams_held: number;
  attempts: number;
  trust_average: number | null;
  ai_flags: number;
  confirmed_violations: number;
  ai_flags_per_100: number | null;
  violations_per_100: number | null;
}

export interface FlagTypeRow {
  event_type: string;
  count: number;
  confirmed: number;
  rejected: number;
}

export interface FlagDecisions {
  confirmed: number;
  rejected: number;
  inconclusive: number;
  pending: number;
}

export interface TopRiskRow {
  exam_id: string;
  exam_title: string;
  group_id: string | null;
  group_name: string | null;
  attempts: number;
  violation_attempts: number;
  violation_rate: number;
  ai_flags: number;
  trust_average: number | null;
}

export interface AnalyticsOverview {
  date_from: string;
  date_to: string;
  previous_from: string;
  previous_to: string;
  exam_id: string | null;
  group_id: string | null;
  generated_at: string;
  totals: OverviewTotals;
  previous: OverviewTotals;
  weeks: OverviewWeek[];
  flag_types: FlagTypeRow[];
  decisions: FlagDecisions;
  top_risks: TopRiskRow[];
  top_risks_total: number;
  groups: { id: string; name: string }[];
  human_review_required: boolean;
}

export type Scope = "exam" | "group" | "all";
export type PeriodPreset = "7" | "30" | "90" | "365" | "custom";

export interface AnalyticsFilter {
  scope: Scope;
  examId: string;
  groupId: string;
  preset: PeriodPreset;
  /** YYYY-MM-DD, used when preset is «custom». */
  from: string;
  to: string;
}
