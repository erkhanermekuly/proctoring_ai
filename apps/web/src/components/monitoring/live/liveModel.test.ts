import { describe, expect, it } from "vitest";

import {
  avatarColor,
  computeKpis,
  examGroupNames,
  filterCounts,
  groupRows,
  incidentConfidence,
  liveState,
  matchesSearch,
  sortRows,
  splitDuration,
  type LiveRow,
} from "./liveModel";

function row(partial: Partial<LiveRow> & { id: string }): LiveRow {
  return {
    student_id: `s-${partial.id}`,
    student_name: partial.id,
    status: "IN_PROGRESS",
    started_at: null,
    server_deadline: null,
    submitted_at: null,
    risk_score: null,
    risk_profile: null,
    open_incidents: 0,
    last_heartbeat_at: null,
    ...partial,
  };
}

const A = { id: "g-a", name: "ВТиПО-22-1" };
const B = { id: "g-b", name: "ВТиПО-22-2" };

describe("liveModel", () => {
  it("classifies attempt states", () => {
    expect(liveState({ status: "IN_PROGRESS" })).toBe("online");
    expect(liveState({ status: "SUBMITTING" })).toBe("online");
    expect(liveState({ status: "TEMP_OFFLINE" })).toBe("offline");
    expect(liveState({ status: "IDENTITY_CHECK" })).toBe("waiting");
    expect(liveState({ status: "COMPLETED" })).toBe("finished");
    expect(liveState({ status: "TERMINATED" })).toBe("finished");
  });

  it("groups by the first group, sorted by name, with «no group» last", () => {
    const rows = [
      row({ id: "1", groups: [B, A] }),
      row({ id: "2", groups: [A] }),
      row({ id: "3", groups: [] }),
      row({ id: "4", groups: [B] }),
    ];
    const groups = groupRows(rows, "ru");
    expect(groups.map((group) => group.id)).toEqual(["g-a", "g-b", null]);
    expect(groups[1].rows.map((item) => item.id)).toEqual(["1", "4"]);
    expect(groups.flatMap((group) => group.rows)).toHaveLength(4);
    expect(examGroupNames(rows, "ru")).toEqual(["ВТиПО-22-1", "ВТиПО-22-2"]);
  });

  it("counts KPIs over running attempts by risk band", () => {
    const rows = [
      row({ id: "ok", risk_score: 0.05, open_incidents: 1 }),
      row({ id: "none", risk_score: null }),
      row({ id: "att", risk_score: 0.2 }),
      row({ id: "sus", risk_score: 0.4, status: "TEMP_OFFLINE" }),
      row({ id: "vio", risk_score: 0.8, open_incidents: 2 }),
      row({ id: "wait", status: "IDENTITY_CHECK" }),
      row({ id: "done", status: "COMPLETED", risk_score: 0.9 }),
    ];
    expect(computeKpis(rows)).toEqual({ total: 7, online: 4, active: 5, ok: 2, attention: 2, suspicion: 1, violation: 1, openIncidents: 3 });
    expect(filterCounts(rows)).toEqual({ all: 7, problem: 4, ok: 2, away: 3 });
  });

  it("sorts flagged first, then by name", () => {
    const rows = [row({ id: "Б", risk_score: 0.01 }), row({ id: "А", risk_score: 0.01 }), row({ id: "В", risk_score: 0.6 }), row({ id: "Г", status: "READY" })];
    expect(sortRows(rows, true, "ru").map((item) => item.id)).toEqual(["В", "А", "Б", "Г"]);
    expect(sortRows(rows, false, "ru").map((item) => item.id)).toEqual(["А", "Б", "В", "Г"]);
  });

  it("searches names case-insensitively", () => {
    expect(matchesSearch({ student_name: "Дана Қасымова" }, "қасым")).toBe(true);
    expect(matchesSearch({ student_name: "Дана Қасымова" }, "  ")).toBe(true);
    expect(matchesSearch({ student_name: "Дана Қасымова" }, "ким")).toBe(false);
  });

  it("picks a stable avatar colour and the primary event confidence", () => {
    expect(avatarColor("student-1")).toBe(avatarColor("student-1"));
    const base = { id: "e", severity: "low", started_at: "", ended_at: null, quality_score: null };
    expect(
      incidentConfidence({
        primary_event_type: "PHONE_DETECTED",
        events: [
          { ...base, event_type: "HEAD_AWAY", confidence: 0.99 },
          { ...base, event_type: "PHONE_DETECTED", confidence: 0.88 },
        ],
      }),
    ).toBe(0.88);
    expect(incidentConfidence({ primary_event_type: "PROCTOR_MANUAL", events: [{ ...base, event_type: "PROCTOR_MANUAL", confidence: null }] })).toBeNull();
    expect(splitDuration(125 * 60_000 + 59_000)).toEqual({ hours: 2, minutes: 5 });
  });
});
