import { describe, expect, it } from "vitest";

import { reviewOutcome, reviewSummary, type StudentReviewItem } from "./review";

function item(overrides: Partial<StudentReviewItem>): StudentReviewItem {
  return {
    question_id: "q",
    number: 1,
    question_type: "SINGLE_CHOICE",
    prompt: "2 + 2?",
    content_json: null,
    options: [],
    correct_answer: 1,
    max_points: 2,
    manual: false,
    answered: true,
    value: "a",
    is_correct: true,
    awarded_points: 2,
    requires_manual_grading: false,
    file: null,
    attachments: [],
    ...overrides,
  };
}

describe("student review outcome", () => {
  it("classifies auto-graded answers", () => {
    expect(reviewOutcome(item({}))).toBe("correct");
    expect(reviewOutcome(item({ is_correct: false, awarded_points: 0 }))).toBe("incorrect");
    expect(reviewOutcome(item({ is_correct: false, awarded_points: 1 }))).toBe("partial");
    expect(reviewOutcome(item({ answered: false, value: null, is_correct: null, awarded_points: null }))).toBe("empty");
  });

  it("classifies manually graded answers by points, pending until graded", () => {
    const essay = item({ question_type: "ESSAY", manual: true, is_correct: null });
    expect(reviewOutcome({ ...essay, requires_manual_grading: true, awarded_points: null })).toBe("pending");
    expect(reviewOutcome({ ...essay, awarded_points: null })).toBe("pending");
    expect(reviewOutcome({ ...essay, awarded_points: 2 })).toBe("correct");
    expect(reviewOutcome({ ...essay, awarded_points: 1 })).toBe("partial");
    expect(reviewOutcome({ ...essay, awarded_points: 0 })).toBe("incorrect");
  });

  it("counts outcomes for the summary line", () => {
    const items = [item({}), item({ is_correct: false, awarded_points: 0 }), item({ answered: false, awarded_points: null, is_correct: null })];
    expect(reviewSummary(items)).toEqual({ correct: 1, incorrect: 1, partial: 0, pending: 0, empty: 1 });
  });
});
