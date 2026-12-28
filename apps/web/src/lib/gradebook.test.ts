import { describe, expect, it } from "vitest";

import {
  cellKind,
  defaultGroupId,
  filterStudents,
  isUngrouped,
  percentOf,
  scoreBand,
  type GradebookGroupItem,
  type GradebookStudent,
} from "./gradebook";

function student(full_name: string, email: string): GradebookStudent {
  return { id: email, full_name, email, cells: [], finished: 0, average_fraction: null };
}

describe("gradebook", () => {
  it("переводит долю балла в процент и ограничивает диапазон", () => {
    expect(percentOf(0.846)).toBe(85);
    expect(percentOf(1.2)).toBe(100);
    expect(percentOf(-0.1)).toBe(0);
    expect(percentOf(null)).toBeNull();
    expect(percentOf(Number.NaN)).toBeNull();
  });

  it("делит результат на полосы по границам 85 / 70 / 50", () => {
    expect(scoreBand(0.85)).toBe("high");
    expect(scoreBand(0.849)).toBe("high");
    expect(scoreBand(0.7)).toBe("good");
    expect(scoreBand(0.5)).toBe("fair");
    expect(scoreBand(0.49)).toBe("low");
    expect(scoreBand(null)).toBeNull();
  });

  it("выбирает вид ячейки по состоянию попытки", () => {
    expect(cellKind({ state: "NOT_ASSIGNED", fraction: null })).toBe("notAssigned");
    expect(cellKind({ state: "NOT_STARTED", fraction: null })).toBe("notStarted");
    expect(cellKind({ state: "IN_PROGRESS", fraction: null })).toBe("progress");
    expect(cellKind({ state: "COMPLETED", fraction: 0.5 })).toBe("score");
    // Сдана, но балла ещё нет (например, только ручные вопросы) — ждёт проверки.
    expect(cellKind({ state: "COMPLETED", fraction: null })).toBe("pending");
    expect(cellKind({ state: "TERMINATED", fraction: null })).toBe("terminated");
    expect(cellKind({ state: "TERMINATED", fraction: 0.25 })).toBe("score");
  });

  it("фильтрует студентов по имени и e-mail без учёта регистра", () => {
    const rows = [student("Айгерим Сапарова", "aigerim@example.edu"), student("Student A2", "student-a2@example.edu")];
    expect(filterStudents(rows, "")).toBe(rows);
    expect(filterStudents(rows, "  сапар ")).toHaveLength(1);
    expect(filterStudents(rows, "A2@")).toEqual([rows[1]]);
    expect(filterStudents(rows, "nobody")).toEqual([]);
  });
});

describe("which group the journal opens", () => {
  const group = (id: string, members: number, exams: number, kind?: "GROUP" | "UNGROUPED"): GradebookGroupItem => ({
    id, name: id, code: null, member_count: members, exam_count: exams, kind,
  });

  it("skips empty groups when another one has results", () => {
    const items = [group("empty", 0, 0), group("students-only", 3, 0), group("results", 2, 1), group("ungrouped", 1, 2, "UNGROUPED")];
    expect(defaultGroupId(items, "")).toBe("results");
  });

  it("opens the students without a group when only they have results", () => {
    expect(defaultGroupId([group("empty", 0, 0), group("ungrouped", 1, 2, "UNGROUPED")], "")).toBe("ungrouped");
  });

  it("keeps the group chosen before, even an empty one, while it is still available", () => {
    const items = [group("empty", 0, 0), group("results", 2, 1)];
    expect(defaultGroupId(items, "empty")).toBe("empty");
    expect(defaultGroupId(items, "gone")).toBe("results");
  });

  it("falls back to a group with students, then to the first one, then to none", () => {
    expect(defaultGroupId([group("empty", 0, 0), group("students-only", 3, 0)], "")).toBe("students-only");
    expect(defaultGroupId([group("empty", 0, 0)], "")).toBe("empty");
    expect(defaultGroupId([], "")).toBe("");
  });

  it("recognises the section of students without a group by its kind, not by its name", () => {
    expect(isUngrouped(group("ungrouped", 1, 1, "UNGROUPED"))).toBe(true);
    expect(isUngrouped(group("ungrouped", 1, 1))).toBe(false);
  });
});
