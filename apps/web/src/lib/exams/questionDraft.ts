/**
 * Editor model of a question and its conversion to the canonical API format
 * (docs/api/contracts.md, «Канонические форматы ответов»): the author marks correct options by
 * item, the payload carries option positions / target indexes.
 *
 * ORDERING: the author arranges items in the correct order; on save the stored option order is
 * shuffled and `correct_answer` lists the stored positions in the correct order, so the stored
 * position never reveals the answer even if it leaked.
 */
import type { QuestionType } from "../types";
import type { AuthoringQuestion, Problem, QuestionPayload } from "../types/exams";

export const OPTION_TYPES: readonly QuestionType[] = ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "MATCHING", "ORDERING"];
export const MANUAL_TYPES: readonly QuestionType[] = ["SHORT_TEXT", "ESSAY", "IMAGE_FILE"];
/** Типы вопросов теста: проверяются автоматически, ручная проверка работ не нужна. */
export const TEST_TYPES: readonly QuestionType[] = ["SINGLE_CHOICE", "MULTIPLE_CHOICE", "TRUE_FALSE", "NUMERIC", "FILL_IN_THE_BLANK", "MATCHING", "ORDERING"];
export const TEXT_HINT_TYPES: readonly QuestionType[] = ["SHORT_TEXT", "ESSAY", "FILL_IN_THE_BLANK"];
export const DIFFICULTIES = ["EASY", "MEDIUM", "HARD"] as const;
const MANAGED_CONTENT_KEYS = ["targets", "tolerance", "unit", "case_sensitive", "placeholder"];
export const MAX_POINTS = 10_000;

export interface DraftItem {
  key: string;
  text: string;
}

export interface QuestionDraft {
  type: QuestionType;
  prompt: string;
  points: string;
  difficulty: string;
  tags: string;
  /** Choice options; ORDERING items in the correct order; MATCHING left column. */
  options: DraftItem[];
  /** Keys of correct options (SINGLE_CHOICE: at most one). */
  correct: string[];
  trueFalse: boolean | null;
  /** MATCHING right column (`content.targets`). */
  targets: DraftItem[];
  /** MATCHING: left item key → target key. */
  matches: Record<string, string>;
  numeric: string;
  tolerance: string;
  unit: string;
  alternatives: string[];
  caseSensitive: boolean;
  placeholder: string;
  /** Unknown `content` keys are kept as they are when a question is edited. */
  extraContent: Record<string, unknown>;
}

let sequence = 0;

export function newItem(text = ""): DraftItem {
  sequence += 1;
  return { key: `item-${sequence}`, text };
}

export function hasOptions(type: QuestionType): boolean {
  return OPTION_TYPES.includes(type);
}

export function isManual(type: QuestionType): boolean {
  return MANUAL_TYPES.includes(type);
}

export function emptyDraft(type: QuestionType = "SINGLE_CHOICE"): QuestionDraft {
  return {
    type,
    prompt: "",
    points: "1",
    difficulty: "",
    tags: "",
    options: hasOptions(type) ? [newItem(), newItem()] : [],
    correct: [],
    trueFalse: null,
    targets: type === "MATCHING" ? [newItem(), newItem()] : [],
    matches: {},
    numeric: "",
    tolerance: "",
    unit: "",
    alternatives: [""],
    caseSensitive: false,
    placeholder: "",
    extraContent: {},
  };
}

/** New type, same prompt/points/tags; option texts survive between option-based types. */
export function changeType(draft: QuestionDraft, type: QuestionType): QuestionDraft {
  const next = emptyDraft(type);
  return {
    ...next,
    prompt: draft.prompt,
    points: draft.points,
    difficulty: draft.difficulty,
    tags: draft.tags,
    placeholder: TEXT_HINT_TYPES.includes(type) ? draft.placeholder : "",
    options: hasOptions(type) && draft.options.length >= 2 ? draft.options : next.options,
    targets: type === "MATCHING" && draft.targets.length >= 2 ? draft.targets : next.targets,
    extraContent: draft.extraContent,
  };
}

export function parseNumber(text: string): number {
  const trimmed = text.trim().replace(",", ".");
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

export function targetTexts(content: Record<string, unknown> | null | undefined): string[] {
  const raw = content?.targets;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => (item && typeof item === "object" ? String((item as { text?: unknown }).text ?? "") : String(item)));
}

export function draftFromQuestion(question: AuthoringQuestion): QuestionDraft {
  const content = question.content_json ?? {};
  const stored = [...question.options].sort((left, right) => left.position - right.position);
  const items = stored.map((option) => ({ key: option.id, text: option.text }));
  const correct = question.correct_answer_json;
  const draft: QuestionDraft = {
    ...emptyDraft(question.question_type),
    prompt: question.prompt,
    points: String(question.points),
    difficulty: question.difficulty ?? "",
    tags: (question.tags_json ?? []).join(", "),
    options: items,
    targets: [],
    extraContent: Object.fromEntries(Object.entries(content).filter(([key]) => !MANAGED_CONTENT_KEYS.includes(key))),
    placeholder: typeof content.placeholder === "string" ? content.placeholder : "",
  };
  switch (question.question_type) {
    case "SINGLE_CHOICE":
      draft.correct = isInt(correct) && items[correct] ? [items[correct].key] : [];
      break;
    case "MULTIPLE_CHOICE":
      draft.correct = Array.isArray(correct)
        ? correct
            .filter(isInt)
            .map((position) => items[position]?.key)
            .filter((key): key is string => typeof key === "string")
        : [];
      break;
    case "ORDERING": {
      const isPermutation = Array.isArray(correct) && correct.every(isInt) && correct.length === items.length;
      draft.options = isPermutation
        ? (correct as number[]).map((position) => items[position]).filter((item): item is DraftItem => Boolean(item))
        : items;
      if (draft.options.length !== items.length) draft.options = items;
      break;
    }
    case "MATCHING": {
      draft.targets = targetTexts(content).map((text) => newItem(text));
      const indexes = Array.isArray(correct) ? correct : [];
      draft.matches = Object.fromEntries(
        items
          .map((item, position) => [item.key, draft.targets[indexes[position] as number]?.key] as const)
          .filter((entry): entry is readonly [string, string] => typeof entry[1] === "string"),
      );
      break;
    }
    case "TRUE_FALSE":
      draft.trueFalse = typeof correct === "boolean" ? correct : null;
      break;
    case "NUMERIC":
      draft.numeric = typeof correct === "number" ? String(correct) : "";
      draft.tolerance = typeof content.tolerance === "number" ? String(content.tolerance) : "";
      draft.unit = typeof content.unit === "string" ? content.unit : "";
      break;
    case "FILL_IN_THE_BLANK":
      draft.alternatives = typeof correct === "string" ? [correct] : Array.isArray(correct) ? correct.map(String) : [""];
      draft.caseSensitive = content.case_sensitive === true;
      break;
    default:
      break;
  }
  return draft;
}

/** Random permutation (Fisher–Yates); `random` is injectable for tests. */
export function permutation(size: number, random: () => number = Math.random): number[] {
  const order = Array.from({ length: size }, (_, index) => index);
  for (let index = size - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}

export function splitTags(text: string): string[] {
  const seen = new Set<string>();
  return text
    .split(",")
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.toLocaleLowerCase();
      if (!tag || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export function draftToPayload(draft: QuestionDraft, random: () => number = Math.random): QuestionPayload {
  const content: Record<string, unknown> = { ...draft.extraContent };
  let options: { text: string }[] = [];
  let correct: unknown = null;
  const texts = draft.options.map((item) => ({ text: item.text.trim() }));
  switch (draft.type) {
    case "SINGLE_CHOICE": {
      options = texts;
      const index = draft.options.findIndex((item) => item.key === draft.correct[0]);
      correct = index >= 0 ? index : null;
      break;
    }
    case "MULTIPLE_CHOICE":
      options = texts;
      correct = draft.options.flatMap((item, index) => (draft.correct.includes(item.key) ? [index] : []));
      break;
    case "ORDERING": {
      const order = permutation(texts.length, random);
      options = order.map((index) => texts[index]);
      correct = texts.map((_, index) => order.indexOf(index));
      break;
    }
    case "MATCHING":
      options = texts;
      content.targets = draft.targets.map((item) => item.text.trim());
      correct = draft.options.map((item) => draft.targets.findIndex((target) => target.key === draft.matches[item.key]));
      break;
    case "TRUE_FALSE":
      correct = draft.trueFalse;
      break;
    case "NUMERIC":
      correct = Number.isFinite(parseNumber(draft.numeric)) ? parseNumber(draft.numeric) : null;
      if (draft.tolerance.trim()) content.tolerance = parseNumber(draft.tolerance);
      if (draft.unit.trim()) content.unit = draft.unit.trim();
      break;
    case "FILL_IN_THE_BLANK": {
      const alternatives = draft.alternatives.map((item) => item.trim()).filter(Boolean);
      correct = alternatives.length === 1 ? alternatives[0] : alternatives;
      content.case_sensitive = draft.caseSensitive;
      break;
    }
    default:
      break;
  }
  if (TEXT_HINT_TYPES.includes(draft.type) && draft.placeholder.trim()) content.placeholder = draft.placeholder.trim();
  return {
    question_type: draft.type,
    prompt: draft.prompt,
    content: Object.keys(content).length ? content : null,
    correct_answer: correct,
    options,
    points: parseNumber(draft.points),
    difficulty: draft.difficulty || null,
    tags: splitTags(draft.tags),
  };
}

function duplicates(items: DraftItem[]): boolean {
  const normalized = items.map((item) => item.text.trim().toLocaleLowerCase());
  return new Set(normalized).size !== normalized.length;
}

/** Client-side checks with the same codes as the server's `QUESTION_INVALID` errors. */
export function draftProblems(draft: QuestionDraft): Problem[] {
  const problems: Problem[] = [];
  const add = (field: string, code: string) => problems.push({ field, code });
  if (!draft.prompt.trim()) add("prompt", "PROMPT_REQUIRED");
  const points = parseNumber(draft.points);
  if (!(points > 0 && points <= MAX_POINTS)) add("points", "POINTS_INVALID");
  if (splitTags(draft.tags).some((tag) => tag.length > 64)) add("tags", "TAG_TOO_LONG");
  if (hasOptions(draft.type)) {
    if (draft.options.length < 2) add("options", "OPTIONS_REQUIRED");
    if (draft.options.some((item) => !item.text.trim())) add("options", "OPTION_EMPTY");
    else if (duplicates(draft.options)) add("options", "OPTION_DUPLICATE");
  }
  switch (draft.type) {
    case "SINGLE_CHOICE":
    case "MULTIPLE_CHOICE":
      if (!draft.options.some((item) => draft.correct.includes(item.key))) add("correct_answer", "CORRECT_REQUIRED");
      break;
    case "MATCHING":
      if (draft.targets.length < 2) add("content.targets", "TARGETS_REQUIRED");
      else if (draft.targets.some((item) => !item.text.trim())) add("content.targets", "TARGET_EMPTY");
      else if (duplicates(draft.targets)) add("content.targets", "TARGET_DUPLICATE");
      if (draft.options.some((item) => !draft.targets.some((target) => target.key === draft.matches[item.key]))) {
        add("correct_answer", "MATCH_MISSING");
      }
      break;
    case "TRUE_FALSE":
      if (draft.trueFalse === null) add("correct_answer", "CORRECT_REQUIRED");
      break;
    case "NUMERIC":
      if (!Number.isFinite(parseNumber(draft.numeric))) add("correct_answer", "NUMBER_INVALID");
      if (draft.tolerance.trim() && !(parseNumber(draft.tolerance) >= 0)) add("content.tolerance", "TOLERANCE_INVALID");
      break;
    case "FILL_IN_THE_BLANK":
      if (!draft.alternatives.some((item) => item.trim())) add("correct_answer", "CORRECT_REQUIRED");
      break;
    default:
      break;
  }
  return problems;
}

/** Moves an element within a copy of the array (no-op for out-of-range targets). */
export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length || from === to) return items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
