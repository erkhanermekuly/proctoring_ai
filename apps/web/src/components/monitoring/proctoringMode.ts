import type { TFunction } from "i18next";

import type { MonitoredSession, ProctoringMode } from "../../lib/types";
import { isLocalProfile } from "../../proctoring/sessionPolicy";

/**
 * Строка монитора `GET /exams/{id}/sessions` с режимом прокторинга из снимка политики сессии
 * (ТЗ §5). Поле добавлено в API вместе с этим типом; старый сервер его не присылает — тогда
 * действует режим по умолчанию HYBRID.
 */
export type MonitorSession = MonitoredSession;

export const DEFAULT_MODE: ProctoringMode = "HYBRID";

/** Незавершённые статусы попытки (как OPEN_SESSION_STATUSES на сервере). */
export const OPEN_SESSION_STATUSES = new Set(["CREATED", "SYSTEM_CHECK", "IDENTITY_CHECK", "READY", "IN_PROGRESS", "TEMP_OFFLINE", "SUBMITTING"]);

export function sessionMode(session: Pick<MonitorSession, "proctoring_mode">): string {
  return session.proctoring_mode || DEFAULT_MODE;
}

/**
 * RECORDED_REVIEW и попытка ещё не завершена: живого наблюдения нет — сообщения, ручные
 * инциденты, эскалация и завершение недоступны, решения по инцидентам — после экзамена
 * (сервер отвечает 409 LIVE_PROCTORING_DISABLED / REVIEW_AFTER_EXAM).
 */
export function awaitingRecordedReview(session: Pick<MonitorSession, "proctoring_mode" | "status">): boolean {
  return sessionMode(session) === "RECORDED_REVIEW" && OPEN_SESSION_STATUSES.has(String(session.status));
}

/** Режимы участников без повторов, в порядке первого появления. */
export function distinctModes(sessions: ReadonlyArray<Pick<MonitorSession, "proctoring_mode">>): string[] {
  return [...new Set(sessions.map(sessionMode))];
}

/** Название режима — то же, что в политиках (`policies.modes.*`). */
export function modeLabel(t: TFunction, mode: string): string {
  return t(`policies.modes.${mode}`, { defaultValue: mode });
}

/**
 * Попытки LOCAL_ONLY и HYBRID_IDENTITY, которые ждут проверки личности перед стартом: сотрудник
 * может подтвердить её очно, фото и видео студента ему не передаются.
 */
export function awaitingLocalIdentity<T extends Pick<MonitorSession, "status" | "processing_profile">>(sessions: readonly T[]): T[] {
  return sessions.filter((session) => String(session.status) === "IDENTITY_CHECK" && isLocalProfile(session.processing_profile));
}

/** Попытки HYBRID_IDENTITY на шаге проверки личности: эталон может зарегистрировать сотрудник. */
export function awaitingFaceReference<T extends Pick<MonitorSession, "status" | "processing_profile">>(sessions: readonly T[]): T[] {
  return awaitingLocalIdentity(sessions).filter((session) => session.processing_profile === "HYBRID_IDENTITY");
}

/** Идущие попытки HYBRID_IDENTITY, где сверка на устройстве прервалась и нужен документ. */
export function awaitingDocumentRecheck<T extends Pick<MonitorSession, "identity_recheck_needed">>(sessions: readonly T[]): T[] {
  return sessions.filter((session) => session.identity_recheck_needed === true);
}
