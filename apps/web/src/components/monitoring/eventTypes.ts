/**
 * Типы событий для фильтров консоли проктора — только те, что реально формируются: браузер
 * студента (proctoring/*.ts) и сервер (PROCTOR_MANUAL). SCREEN_TRACK_ENDED есть в каталоге
 * сервера (ТЗ §34), но клиент его не создаёт (остановка экрана — SCREEN_SHARE_STOP); перевод
 * сохранён для отображения старых данных.
 */
export const EVENT_TYPES = [
  "PHONE_DETECTED",
  "MULTIPLE_FACES",
  "IDENTITY_MISMATCH",
  "FACE_MISSING",
  "HEAD_AWAY",
  "BOOK_PAPER_DETECTED",
  "MULTIPLE_SPEAKERS",
  "VOICE_ACTIVITY",
  "TAB_HIDDEN",
  "WINDOW_BLUR",
  "FULLSCREEN_EXIT",
  "SCREEN_SHARE_STOP",
  "COPY_PASTE",
  "CAMERA_LOST",
  "MIC_LOST",
  "NETWORK_LOST",
  "IDENTITY_UNAVAILABLE",
  "PROCTOR_MANUAL",
] as const;
