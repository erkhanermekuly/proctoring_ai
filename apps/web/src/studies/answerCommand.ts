import { GRAPH, classifyAnswer, proposeStep } from "./classifyAnswer";
import type { QuestionFormat } from "../speech/questionVoice";
import type { Task } from "./types";

/** Способ ответа: текст, подтверждённая расшифровка или текст после отказа голоса. */
export type AnswerMethod = "TEXT" | "VOICE_CONFIRMED" | "TEXT_FALLBACK";

export interface AnswerCommand {
  action: "answer" | "submit";
  target: string;
  expected_version: number;
  idempotency_key: string;
  fields: Record<string, unknown>;
  /** Неизменяемое тело команды: именно оно лежит в локальной очереди до квитанции. */
  body: string;
}

function command(
  action: AnswerCommand["action"],
  target: string,
  expected_version: number,
  idempotency_key: string,
  fields: Record<string, unknown>,
): AnswerCommand {
  return {
    action,
    target,
    expected_version,
    idempotency_key,
    fields,
    body: JSON.stringify({ action, target, expected_version, idempotency_key, ...fields }),
  };
}

/**
 * Команда ответа на текущий шаг. В диалоге, который сервер ведёт по графу, браузер
 * классифицирует подтверждённый текст и предлагает шаг; задание выбирает сервер.
 */
export function buildAnswer(
  task: Task,
  text: string,
  method: AnswerMethod,
  token: string,
  question: QuestionFormat = "NOT_PLAYED",
): AnswerCommand {
  const action = task.state === "PRACTICE" || task.state === "REPEAT" ? "submit" : "answer";
  const fields: Record<string, unknown> = { text, turn_id: task.turn_id };
  if (task.state === "DIALOGUE" && task.graph_version) {
    const label = classifyAnswer(text);
    fields.answer_method = method;
    // Чем прозвучал вопрос — часть формата голосового пилота; звук и черновик не передаются.
    if (task.voice_trial) fields.question_voice = question;
    fields.branch = { version: GRAPH.version, label, step: proposeStep(task.step?.kind ?? "MAIN", label) };
  }
  return command(action, task.id, task.version, token, fields);
}

/** Команда из локальной очереди — в том виде, в каком она была поставлена. */
export function stagedAnswer(body: string): AnswerCommand | null {
  try {
    const { action, target, expected_version, idempotency_key, ...fields } = JSON.parse(body) as Record<
      string,
      unknown
    >;
    if (action !== "answer" && action !== "submit") return null;
    if (typeof target !== "string" || typeof expected_version !== "number" || typeof idempotency_key !== "string") {
      return null;
    }
    return { action, target, expected_version, idempotency_key, fields, body };
  } catch {
    return null;
  }
}

/**
 * Что отправлять: если для шага уже поставлена команда без квитанции, повторяется она —
 * с тем же ключом, текстом и способом ответа. Повтор не превращает устный ответ в текстовый
 * и не создаёт второй ответ.
 */
export function nextCommand(fresh: AnswerCommand, staged: string | undefined): AnswerCommand {
  if (!staged || staged === fresh.body) return fresh;
  return stagedAnswer(staged) ?? fresh;
}
