/**
 * Типы событий для фильтров консоли проктора — только те, что реально формируются: браузер
 * студента (proctoring/*.ts) и сервер (PROCTOR_MANUAL). MULTIPLE_SPEAKERS и SCREEN_TRACK_ENDED
 * есть в каталоге сервера (ТЗ §34), но клиент их не создаёт (остановка экрана — SCREEN_SHARE_STOP);
 * их переводы сохранены для отображения старых данных.
 */
export const EVENT_TYPES = [
  "PHONE_DETECTED",
  "MULTIPLE_FACES",
  "FACE_MISSING",
  "HEAD_AWAY",
  "BOOK_PAPER_DETECTED",
  "VOICE_ACTIVITY",
  "TAB_HIDDEN",
  "WINDOW_BLUR",
  "FULLSCREEN_EXIT",
  "SCREEN_SHARE_STOP",
  "COPY_PASTE",
  "CAMERA_LOST",
  "MIC_LOST",
  "NETWORK_LOST",
  "PROCTOR_MANUAL",
] as const;

export const INCIDENT_STATUSES = ["NEEDS_REVIEW", "INCONCLUSIVE", "CONFIRMED", "REJECTED", "APPEALED", "RESOLVED", "AUTO_GROUPED"] as const;
export const INCIDENT_KINDS = ["AUTO", "MANUAL", "TECHNICAL"] as const;
