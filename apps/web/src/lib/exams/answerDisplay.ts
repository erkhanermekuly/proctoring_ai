/**
 * Human-readable rendering of student answers and stored correct answers for staff views
 * (grading screen, question previews). Canonical formats: student values reference option ids,
 * correct answers reference option positions and target indexes.
 */
import type { AnswerOption } from "../types";
import { targetTexts } from "./questionDraft";

export interface DisplayQuestion {
  question_type: string;
  options: AnswerOption[];
  content_json: Record<string, unknown> | null;
}

export type Translate = (key: string, options?: Record<string, unknown>) => string;

function byPosition(options: AnswerOption[]): AnswerOption[] {
  return [...options].sort((left, right) => left.position - right.position);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function booleanLabel(value: boolean, t: Translate): string {
  return value ? t("questions.true") : t("questions.false");
}

function optionText(question: DisplayQuestion, id: unknown, t: Translate): string {
  return question.options.find((option) => option.id === id)?.text ?? t("authoring.display.unknownOption");
}

/** Lines describing a student's value; empty when there is no answer. */
export function describeValue(question: DisplayQuestion, value: unknown, t: Translate): string[] {
  if (value === null || value === undefined || value === "") return [];
  switch (question.question_type) {
    case "SINGLE_CHOICE":
      return [optionText(question, value, t)];
    case "MULTIPLE_CHOICE":
      return Array.isArray(value) ? value.map((id) => optionText(question, id, t)) : [String(value)];
    case "ORDERING":
      return Array.isArray(value) ? value.map((id, index) => `${index + 1}. ${optionText(question, id, t)}`) : [String(value)];
    case "MATCHING": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [String(value)];
      const targets = targetTexts(question.content_json);
      const mapping = value as Record<string, unknown>;
      return byPosition(question.options).map((option) => {
        const target = mapping[option.id];
        const text = isInt(target) && targets[target] !== undefined ? targets[target] : t("authoring.display.noMatch");
        return `${option.text} → ${text}`;
      });
    }
    case "TRUE_FALSE":
      return typeof value === "boolean" ? [booleanLabel(value, t)] : [String(value)];
    case "IMAGE_FILE":
      if (value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string") {
        return [(value as { name: string }).name];
      }
      return [JSON.stringify(value)];
    default:
      return [typeof value === "string" ? value : JSON.stringify(value)];
  }
}

/** Lines describing the stored correct answer; empty for manually graded types. */
export function describeCorrect(question: DisplayQuestion, correct: unknown, t: Translate): string[] {
  const options = byPosition(question.options);
  const at = (position: unknown) => (isInt(position) ? options[position]?.text : undefined) ?? t("authoring.display.unknownOption");
  const content = question.content_json ?? {};
  switch (question.question_type) {
    case "SINGLE_CHOICE":
      return correct === null || correct === undefined ? [] : [at(correct)];
    case "MULTIPLE_CHOICE":
      return Array.isArray(correct) ? correct.map(at) : [];
    case "ORDERING":
      return Array.isArray(correct) ? correct.map((position, index) => `${index + 1}. ${at(position)}`) : [];
    case "MATCHING": {
      const targets = targetTexts(content);
      if (!Array.isArray(correct)) return [];
      return options.map((option, position) => {
        const target = correct[position];
        return `${option.text} → ${isInt(target) && targets[target] !== undefined ? targets[target] : t("authoring.display.noMatch")}`;
      });
    }
    case "TRUE_FALSE":
      return typeof correct === "boolean" ? [booleanLabel(correct, t)] : [];
    case "NUMERIC": {
      if (typeof correct !== "number") return [];
      const tolerance = typeof content.tolerance === "number" && content.tolerance > 0 ? content.tolerance : null;
      const unit = typeof content.unit === "string" && content.unit ? ` ${content.unit}` : "";
      return [tolerance === null ? `${correct}${unit}` : t("authoring.display.numeric", { value: correct, tolerance, unit })];
    }
    case "FILL_IN_THE_BLANK": {
      const alternatives = typeof correct === "string" ? [correct] : Array.isArray(correct) ? correct.map(String) : [];
      if (!alternatives.length) return [];
      const note = content.case_sensitive === true ? t("authoring.display.caseSensitive") : t("authoring.display.caseInsensitive");
      return [...alternatives, note];
    }
    default:
      return [];
  }
}
