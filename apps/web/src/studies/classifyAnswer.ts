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
  /** Слова отрицания: в части фразы с признаком и во всём её предложении. */
  denials: { clause: string[]; sentence: string[]; clause_break: string; sentence_break: string };
}

export const GRAPH = JSON.parse(raw) as DialogueGraph;

/** NFKC, нижний регистр, только буквы и цифры — как `norm` на сервере. */
export function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * Признак внутри отрицания («не всегда …») — не ошибка: ответ становится `UNCERTAIN`. Правило то
 * же, что `denied` на сервере (`app/studies/rules.py`), слова и границы берутся из графа.
 */
function denied(answer: string, signal: string): boolean {
  const { clause, sentence, clause_break, sentence_break } = GRAPH.denials;
  const text = answer.normalize("NFKC").toLowerCase();
  const around = (breaks: string) => {
    const found = Array.from(text, (char) => (breaks.includes(char) ? "\0" : char))
      .join("")
      .split("\0")
      .filter((part) => normalize(part).includes(signal));
    return found.length ? found : [text];
  };
  const has = (part: string, words: string[]) =>
    (part.match(/[\p{L}\p{N}]+/gu) ?? []).some((word) => words.includes(word));
  return (
    around(clause_break).some((part) => has(part, clause)) || around(sentence_break).some((part) => has(part, sentence))
  );
}

/** Первый совпавший признак; неизвестный ответ — `UNCERTAIN` (основная ветвь). */
export function classifyAnswer(text: string): BranchLabel {
  const token = normalize(text);
  for (const signal of GRAPH.signals) {
    const found = signal.contains.filter((part) => token.includes(part));
    if (signal.exact.includes(token)) found.push(token);
    if (found.length) return found.every((part) => denied(text, part)) ? GRAPH.default : signal.label;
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
