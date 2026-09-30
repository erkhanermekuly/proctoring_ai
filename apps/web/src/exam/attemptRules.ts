/**
 * Правила попытки глазами клиента студента из GET /sessions/{id}: пределы размеров
 * (`exam.limits`) и поведение при долгой потере связи (блок `proctoring`, ТЗ §23).
 * Значения сервера проверяются; отсутствующие или некорректные заменяются значениями по
 * умолчанию, чтобы клиент не оказался строже или мягче сервера из-за констант в коде.
 */
import type { ProctoringSettings } from "../lib/types";
import {
  ANSWER_FILE_MAX_BYTES,
  ANSWER_VALUE_MAX_BYTES,
  IDENTITY_CHECK_MAX_BYTES,
  type DeliveryExam,
  type DeliveryLimits,
  type OfflineAction,
  type OfflineRule,
} from "../lib/types/delivery";

export const DEFAULT_LIMITS: Readonly<DeliveryLimits> = {
  answer_value_max_bytes: ANSWER_VALUE_MAX_BYTES,
  answer_file_max_bytes: ANSWER_FILE_MAX_BYTES,
  identity_check_max_bytes: IDENTITY_CHECK_MAX_BYTES,
};

const OFFLINE_ACTIONS: readonly string[] = ["CONTINUE", "PAUSE", "TERMINATE"] satisfies OfflineAction[];

/** Положительное целое число (байты, минуты). */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Пределы попытки: значения сервера, а вместо отсутствующих — значения по умолчанию. */
export function attemptLimits(exam: Pick<DeliveryExam, "limits"> | null | undefined): DeliveryLimits {
  const raw = exam?.limits ?? {};
  const pick = (key: keyof DeliveryLimits): number => {
    const value = raw[key];
    return isPositiveInteger(value) ? value : DEFAULT_LIMITS[key];
  };
  return {
    answer_value_max_bytes: pick("answer_value_max_bytes"),
    answer_file_max_bytes: pick("answer_file_max_bytes"),
    identity_check_max_bytes: pick("identity_check_max_bytes"),
  };
}

/** Правило долгой потери связи; null — сервер его не сообщил (прежняя версия API). */
export function offlineRule(proctoring: ProctoringSettings | null | undefined): OfflineRule | null {
  const action = proctoring?.offline_action;
  if (!action || !OFFLINE_ACTIONS.includes(action)) return null;
  const minutes = proctoring?.offline_terminate_minutes;
  return { action, terminateMinutes: action === "TERMINATE" && isPositiveInteger(minutes) ? minutes : null };
}
