/** AI question generation seen from the exam (GET/POST /question-banks/{id}/generation). */
import type { SelectedQuestion } from "./examForm";

export interface GenerationJob {
  id: string;
  topic: string;
  language: string;
  requested: number;
  created_count: number;
  status: "PENDING" | "RUNNING" | "DONE" | "FAILED" | string;
  error: string | null;
  /** Questions the job has created so far (active ones), in order. */
  questions: SelectedQuestion[];
}

export interface GenerationState {
  enabled: boolean;
  max_per_job: number;
  jobs: GenerationJob[];
}

/** Questions one generation offers an exam by default. */
export const EXAM_GENERATION_COUNT = 20;
export const GENERATION_LANGUAGES = ["ru", "kk", "en"] as const;

export function isGenerationActive(job: GenerationJob | null | undefined): boolean {
  return Boolean(job && (job.status === "PENDING" || job.status === "RUNNING"));
}

/** Причины остановки, которые сервер пишет в `job.error` как «КОД: подробности». */
export const GENERATION_ERROR_CODES = ["MODEL_UNAVAILABLE", "MODEL_AUTH", "MODEL_FORMAT", "NO_USABLE_QUESTIONS", "NOT_CONFIGURED", "INTERNAL"] as const;
export type GenerationErrorCode = (typeof GENERATION_ERROR_CODES)[number];

export function generationErrorCode(error: string | null | undefined): GenerationErrorCode | null {
  const code = error?.split(":")[0]?.trim() ?? "";
  return (GENERATION_ERROR_CODES as readonly string[]).includes(code) ? (code as GenerationErrorCode) : null;
}

/** Остановка, которую повтор не исправит: нужна настройка сервера (модель, ключ API). */
export function needsAdministrator(code: GenerationErrorCode | null): boolean {
  return code === "NOT_CONFIGURED" || code === "MODEL_AUTH";
}

/** Сколько вопросов задание не доделало — столько предлагается догенерировать. */
export function remainingCount(job: GenerationJob | null | undefined): number {
  return job ? Math.max(0, job.requested - job.created_count) : 0;
}

/** Questions of the job that the exam does not have yet (by id), in the job's order. */
export function questionsToAdd(job: GenerationJob | null | undefined, selected: SelectedQuestion[]): SelectedQuestion[] {
  if (!job) return [];
  const have = new Set(selected.map((question) => question.id));
  return job.questions.filter((question) => !have.has(question.id)).map((question) => ({ ...question }));
}
