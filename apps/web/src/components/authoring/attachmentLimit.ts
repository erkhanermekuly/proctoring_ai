import { ApiError } from "../../api";

/**
 * Лимит размера изображения вопроса по умолчанию (QUESTION_ATTACHMENT_MAX_BYTES на сервере).
 * Эндпоинта с настройками лимитов нет: при ответе 413 ATTACHMENT_TOO_LARGE интерфейс берёт
 * фактический лимит сервера из `detail.max_bytes` и показывает его.
 */
export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

/** Лимит сервера из ошибки 413 ATTACHMENT_TOO_LARGE (`detail.max_bytes`), иначе `null`. */
export function serverAttachmentLimit(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== "ATTACHMENT_TOO_LARGE") return null;
  const detail = error.detail;
  const value = detail && typeof detail === "object" ? (detail as { max_bytes?: unknown }).max_bytes : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
