import { describe, expect, it } from "vitest";

import { deriveInsight, overviewCsv, violationBand } from "./metrics";
import { overviewQuery, periodOf, shiftDays, validRange } from "./period";
import type { AnalyticsOverview, OverviewTotals } from "./types";

const totals = (attempts: number): OverviewTotals => ({
  exams_held: 1,
  attempts,
  attempts_without_technical: attempts,
  trust_average: attempts ? 90 : null,
  trust_sample: attempts,
  ai_flags: 2,
  confirmed_violations: 1,
  ai_flags_per_100: attempts ? 200 / attempts : null,
  violations_per_100: attempts ? 100 / attempts : null,
});

function overview(patch: Partial<AnalyticsOverview> = {}): AnalyticsOverview {
  return {
    date_from: "2026-09-01",
    date_to: "2026-09-30",
    previous_from: "2026-08-02",
    previous_to: "2026-08-31",
    exam_id: null,
    group_id: null,
    generated_at: "2026-09-30T06:00:00Z",
    totals: totals(4),
    previous: totals(0),
    weeks: [],
    flag_types: [],
    decisions: { confirmed: 0, rejected: 0, inconclusive: 0, pending: 0 },
    top_risks: [],
    top_risks_total: 0,
    groups: [],
    human_review_required: true,
    ...patch,
  };
}

describe("analytics period", () => {
  it("builds presets ending today and inclusive custom ranges", () => {
    const today = new Date(2026, 8, 30, 12);
    expect(periodOf({ preset: "30", from: "", to: "" }, today)).toEqual({ from: "2026-09-01", to: "2026-09-30" });
    expect(periodOf({ preset: "7", from: "", to: "" }, today)).toEqual({ from: "2026-09-24", to: "2026-09-30" });
    expect(periodOf({ preset: "custom", from: "2026-01-01", to: "2026-02-01" }, today)).toEqual({ from: "2026-01-01", to: "2026-02-01" });
    expect(shiftDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("validates custom ranges like the API (ordered, at most 366 days)", () => {
    expect(validRange("2026-01-01", "2026-01-01")).toBe(true);
    expect(validRange("2026-01-02", "2026-01-01")).toBe(false);
    expect(validRange("2025-01-01", "2026-01-02")).toBe(false);
    expect(validRange("", "2026-01-02")).toBe(false);
  });

  it("sends exam, group and the browser offset", () => {
    const query = new URLSearchParams(
      overviewQuery({ scope: "exam", examId: "e1", groupId: "", preset: "custom", from: "2026-09-01", to: "2026-09-10" }),
    );
    expect(query.get("date_from")).toBe("2026-09-01");
    expect(query.get("exam_id")).toBe("e1");
    expect(query.has("group_id")).toBe(false);
    expect(query.get("utc_offset_minutes")).toMatch(/^-?\d+$/);
  });
});

describe("analytics metrics", () => {
  it("bands the violation share", () => {
    expect(violationBand(0)).toBe("ok");
    expect(violationBand(0.04)).toBe("att");
    expect(violationBand(0.06)).toBe("sus");
    expect(violationBand(0.2)).toBe("vio");
  });

  it("derives the insight only from data", () => {
    expect(deriveInsight(overview())).toBeNull();
    expect(deriveInsight(overview({ decisions: { confirmed: 0, rejected: 0, inconclusive: 0, pending: 3 } }))).toEqual({
      kind: "pending",
      count: 3,
    });
    const insight = deriveInsight(
      overview({
        flag_types: [
          { event_type: "HEAD_AWAY", count: 10, confirmed: 1, rejected: 6 },
          { event_type: "TAB_HIDDEN", count: 5, confirmed: 2, rejected: 1 },
        ],
      }),
    );
    expect(insight).toEqual({ kind: "rejected", eventType: "HEAD_AWAY", rejected: 6, decided: 7 });
  });

  it("exports a CSV with BOM, escaping and formula protection", () => {
    const csv = overviewCsv(
      overview({
        top_risks: [
          {
            exam_id: "e",
            exam_title: '=cmd, "x"',
            group_id: null,
            group_name: null,
            attempts: 4,
            violation_attempts: 1,
            violation_rate: 0.25,
            ai_flags: 2,
            trust_average: 90,
          },
        ],
      }),
      (key) => key,
      (type) => type,
    );
    expect(csv.startsWith("﻿period,2026-09-01,2026-09-30")).toBe(true);
    expect(csv).toContain(`"'=cmd, ""x""",,4,1,0.25,90`);
  });
});
