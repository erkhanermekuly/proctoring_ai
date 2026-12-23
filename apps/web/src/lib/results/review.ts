/**
 * Разбор своей попытки студентом (`GET /me/sessions/{id}/review`): те же вопросы и ответы, что у
 * проверяющего, но без его комментариев; исход каждого вопроса — для бейджа и сводки.
 */
import type { BadgeTone } from "../../components/StatusBadge";
import type { GradingItem, MyResult } from "../types/exams";

export type StudentReviewItem = Pick<
  GradingItem,
  | "question_id"
  | "number"
  | "question_type"
  | "prompt"
  | "content_json"
  | "options"
  | "correct_answer"
  | "max_points"
  | "manual"
  | "answered"
  | "value"
  | "is_correct"
  | "awarded_points"
  | "requires_manual_grading"
  | "file"
  | "attachments"
>;

export interface StudentReview {
  result: MyResult;
  /** false — экзамен ещё идёт у других: правильных ответов, отметок и баллов по вопросам нет. */
  answers_visible: boolean;
  /** Раньше этого времени ответы не откроются; null — срок прошёл, но кто-то ещё сдаёт. */
  answers_visible_after: string | null;
  items: StudentReviewItem[];
}

export type ReviewOutcome = "correct" | "incorrect" | "partial" | "pending" | "empty";

export const OUTCOME_TONES: Record<ReviewOutcome, BadgeTone> = {
  correct: "success",
  incorrect: "danger",
  partial: "warning",
  pending: "info",
  empty: "muted",
};

/** Исход вопроса: без ответа, ждёт ручной проверки, верно, частично (есть баллы), неверно. */
export function reviewOutcome(item: Pick<StudentReviewItem, "answered" | "requires_manual_grading" | "is_correct" | "awarded_points" | "max_points">): ReviewOutcome {
  if (!item.answered) return "empty";
  if (item.requires_manual_grading) return "pending";
  const points = item.awarded_points;
  if (item.is_correct === true) return "correct";
  if (item.is_correct === false) return points !== null && points > 0 ? "partial" : "incorrect";
  // Ручная оценка без флага верно/неверно — по баллам.
  if (points === null) return "pending";
  if (points >= item.max_points) return "correct";
  return points > 0 ? "partial" : "incorrect";
}

export type ReviewSummary = Record<ReviewOutcome, number>;

export function reviewSummary(items: StudentReviewItem[]): ReviewSummary {
  const summary: ReviewSummary = { correct: 0, incorrect: 0, partial: 0, pending: 0, empty: 0 };
  for (const item of items) summary[reviewOutcome(item)] += 1;
  return summary;
}
