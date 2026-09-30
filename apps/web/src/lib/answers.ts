import type { TFunction } from "i18next";

import { formatBytes } from "./format";
import type { AnswerFileValue, DeliveryQuestion } from "./types/delivery";

/**
 * Canonical answer values (docs/api/contracts.md, «Канонические форматы ответов»):
 * SINGLE_CHOICE — option id; MULTIPLE_CHOICE / ORDERING — option ids; TRUE_FALSE — boolean;
 * MATCHING — `{left option id: target index}`; NUMERIC — number; text types — string;
 * IMAGE_FILE — `{file_id, name, size, type, sha256}`. The display order of options and
 * MATCHING targets comes from the server; the client never sorts them.
 */
export interface ListItem {
  id: string;
  text: string;
}

export function isAnswered(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return true;
}

/**
 * Types whose answer cannot be removed by editing the control itself: a selected radio stays
 * selected and an order stays a full order. Other types are emptied in place (text, number,
 * checkboxes, selects) or have «Убрать файл».
 */
const CLEARABLE_TYPES: ReadonlySet<string> = new Set(["SINGLE_CHOICE", "TRUE_FALSE", "ORDERING"]);

/** «Очистить ответ» (saves `null`) is offered only where needed and only when there is an answer. */
export function offersClearButton(questionType: string, value: unknown): boolean {
  return CLEARABLE_TYPES.has(questionType) && isAnswered(value);
}

/** ORDERING: the student's current order if answered, otherwise the server's order. */
export function orderedOptions(question: DeliveryQuestion, value: unknown): ListItem[] {
  const options = question.options.map((option) => ({ id: option.id, text: option.text }));
  if (!Array.isArray(value) || value.length === 0) return options;
  const byId = new Map(options.map((item) => [item.id, item]));
  const ordered = (value as unknown[])
    .map((id) => byId.get(String(id)))
    .filter((item): item is ListItem => Boolean(item));
  const missing = options.filter((item) => !ordered.includes(item));
  return [...ordered, ...missing];
}

/** MATCHING: keeps only `{left id: integer target index}` pairs of this question. */
export function matchingValue(question: DeliveryQuestion, value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const left = new Set(question.options.map((option) => option.id));
  const targets = new Set(question.targets.map((target) => target.index));
  const result: Record<string, number> = {};
  for (const [leftId, index] of Object.entries(value as Record<string, unknown>)) {
    if (left.has(leftId) && typeof index === "number" && Number.isInteger(index) && targets.has(index)) {
      result[leftId] = index;
    }
  }
  return result;
}

export function isFileAnswer(value: unknown): value is AnswerFileValue {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<AnswerFileValue>;
  return (
    typeof file.file_id === "string" &&
    typeof file.name === "string" &&
    typeof file.size === "number" &&
    typeof file.type === "string" &&
    typeof file.sha256 === "string"
  );
}

/** Human-readable rendering of an answer value for dialogs and summaries. */
export function describeAnswer(question: DeliveryQuestion, value: unknown, t: TFunction): string {
  if (!isAnswered(value) && value !== false && value !== 0) return t("exam.runner.unanswered");
  const optionText = (id: unknown) => question.options.find((option) => option.id === String(id))?.text ?? String(id);
  switch (question.question_type) {
    case "SINGLE_CHOICE":
      return optionText(value);
    case "MULTIPLE_CHOICE":
      return Array.isArray(value) ? value.map(optionText).join(", ") : String(value);
    case "TRUE_FALSE":
      if (typeof value === "boolean") return value ? t("delivery.trueFalse.true") : t("delivery.trueFalse.false");
      return String(value);
    case "MATCHING":
      return Object.entries(matchingValue(question, value))
        .map(([leftId, index]) => {
          const target = question.targets.find((item) => item.index === index)?.text ?? String(index);
          return `${optionText(leftId)} → ${target}`;
        })
        .join("; ");
    case "ORDERING":
      return orderedOptions(question, value)
        .map((item, index) => `${index + 1}. ${item.text}`)
        .join("; ");
    case "IMAGE_FILE":
      return isFileAnswer(value) ? `${value.name} (${formatBytes(value.size)})` : t("exam.runner.unanswered");
    default:
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}
