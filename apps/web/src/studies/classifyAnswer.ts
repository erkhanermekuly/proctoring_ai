import raw from "./dialogueGraph.json?raw";

/**
 * Классификация подтверждённого ответа в браузере (план P0-09).
 *
 * Правила — открытая часть версионированного графа переходов (`dialogueGraph.json`, пишет
 * сервер: `python -m app.studies.graph`). В ней нет идентификаторов заданий, группы и
 * эталонных ответов: только документированные признаки типовой ошибки и неполного ответа.
 * Полный ответ браузер не распознаёт — он идёт по основной ветви, как и любой неизвестный.
 * Сервер повторяет классификацию по тем же правилам и сам выбирает следующее задание.
 */
export type BranchLabel = "MULTIPLICITY_ERROR" | "MATCHES_ONLY" | "PARTIAL" | "UNCERTAIN";
export type StepKind = "MAIN" | "CLARIFICATION";
export type NextStep = "CLARIFY" | "ADVANCE";

interface Signal {
  label: BranchLabel;
  exact: string[];
  contains: string[];
}

export interface DialogueGraph {
  version: string;
  digest: string;
  normalization: string;
  stages: string[];
  labels: BranchLabel[];
  default: BranchLabel;
  steps: Record<StepKind, Record<BranchLabel, NextStep>>;
  clarifications_per_stage: number;
  signals: Signal[];
}

export const GRAPH = JSON.parse(raw) as DialogueGraph;

/** NFKC, нижний регистр, только буквы и цифры — как `norm` на сервере. */
export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Первый совпавший признак; неизвестный ответ — `UNCERTAIN` (основная ветвь). */
export function classifyAnswer(text: string): BranchLabel {
  const token = normalize(text);
  for (const signal of GRAPH.signals) {
    if (signal.exact.includes(token) || signal.contains.some((part) => token.includes(part))) return signal.label;
  }
  return GRAPH.default;
}

/** Шаг, который браузер предлагает серверу: уточнение или переход к следующему действию. */
export function proposeStep(kind: StepKind, label: BranchLabel): NextStep {
  return GRAPH.steps[kind]?.[label] ?? "ADVANCE";
}

/** Сервер ведёт диалог по той же версии графа, что загружена в браузере. */
export function graphCurrent(task: { graph_version?: string; graph_digest?: string }): boolean {
  return task.graph_version === GRAPH.version && task.graph_digest === GRAPH.digest;
}
