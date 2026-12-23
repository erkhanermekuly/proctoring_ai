/**
 * Сдача экзамена (F2b): студенческие формы ответов API (docs/api/contracts.md,
 * «Сдача экзамена (F2b)»). Авторских позиций вариантов и правильных ответов здесь нет:
 * порядок показа задаёт сервер, клиент ничего не сортирует.
 */
import type { QuestionType, ResultsVisibility } from "../types";

export interface DeliveryOption {
  id: string;
  text: string;
  /** Номер в порядке показа этой попытки (не авторская позиция). */
  position: number;
}

/** Цель MATCHING: `index` — значение в ответе студента, порядок показа — серверный. */
export interface MatchingTarget {
  index: number;
  text: string;
}

export interface DeliveryAttachment {
  id: string;
  filename: string;
  media_type: string;
  /** Короткоживущая ссылка /api/v1/media/<token>, действует до конца попытки. */
  url: string;
  expires_at: string;
}

export interface DeliveryQuestion {
  id: string;
  question_type: QuestionType | string;
  prompt: string;
  /** Только презентационные ключи: tolerance, unit, case_sensitive, placeholder. */
  content_json: Record<string, unknown> | null;
  points: number;
  options: DeliveryOption[];
  targets: MatchingTarget[];
  attachments: DeliveryAttachment[];
}

/** Экзамен глазами студента (назначения и попытка). */
export interface StudentExam {
  id: string;
  title: string;
  description: string | null;
  status: string;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  max_attempts: number;
  consent_version: string;
  requires_camera: boolean;
  requires_microphone: boolean;
  requires_screen_share: boolean;
  requires_identity_check: boolean;
  allowed_materials: string | null;
  results_visibility: ResultsVisibility;
}

/** Пределы размеров, которые проверяет сервер, в байтах (`exam.limits` в GET /sessions/{id}). */
export interface DeliveryLimits {
  answer_value_max_bytes: number;
  answer_file_max_bytes: number;
  identity_check_max_bytes: number;
}

export interface DeliveryExam extends StudentExam {
  randomize_questions: boolean;
  randomize_options: boolean;
  /** Число вопросов попытки (с учётом случайной выборки), известно и до старта. */
  question_count: number;
  questions: DeliveryQuestion[];
  /** Нет в ответах прежних версий API — тогда действуют пределы по умолчанию (ниже). */
  limits?: Partial<DeliveryLimits> | null;
}

/** Поведение при долгой потере связи из блока `proctoring` попытки (ТЗ §23). */
export type OfflineAction = "CONTINUE" | "PAUSE" | "TERMINATE";

export interface OfflineRule {
  action: OfflineAction;
  /** TERMINATE: минуты без связи до завершения попытки; null — сервер значение не передал. */
  terminateMinutes: number | null;
}

/** Последняя завершённая попытка назначения; баллы null, пока скрыты политикой. */
export interface LastSession {
  id: string;
  attempt_number: number;
  status: string;
  submitted_at: string | null;
  score_earned: number | null;
  score_possible: number | null;
  grading_status: string | null;
  awaiting_proctor_review?: boolean;
}

export type StartBlockedReason = "SESSION_OPEN" | "NO_ATTEMPTS_LEFT" | "NOT_STARTED" | "WINDOW_CLOSED";

/** Значение ответа IMAGE_FILE — ответ `PUT …/answers/{question_id}/file` целиком. */
export interface AnswerFileValue {
  file_id: string;
  name: string;
  size: number;
  type: string;
  sha256: string;
}

export const ANSWER_FILE_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"] as const;
/**
 * Пределы по умолчанию (значения сервера по умолчанию). Действуют, только если сервер не
 * сообщил свои в `exam.limits` — см. `attemptLimits()` в exam/attemptRules.ts.
 */
export const ANSWER_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Предел размера `value` ответа в JSON (как на сервере). */
export const ANSWER_VALUE_MAX_BYTES = 64 * 1024;
/** Предел размера снимка для проверки личности. */
export const IDENTITY_CHECK_MAX_BYTES = 2 * 1024 * 1024;
