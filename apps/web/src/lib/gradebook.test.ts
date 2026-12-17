import { describe, expect, it } from "vitest";

import { cellKind, filterStudents, percentOf, scoreBand, type GradebookStudent } from "./gradebook";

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
