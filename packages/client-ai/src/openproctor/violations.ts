/**
 * Нарушения OpenProctorAI → каталог событий Proctor (packages/contracts/events.json, ADR-022).
 * Исходный тип сохраняется в payload.op_type, итоговый severity_score считает сервер.
 */
import type { EventType } from '@proctoring/contracts';

export type OpViolationType = 'phone_detected' | 'object_detected' | 'multiple_faces' | 'face_substitution' | 'face_missing' | 'gaze_away' | 'voice_detected' | 'tab_switch';

export interface ViolationSpec {
  eventType: EventType;
  /** Детектор политики (ключ detectors), по нему же — model_version события. */
  detector: string;
  /** Уверенность, которую OpenProctorAI отправляет для этого типа (для предметов — score детекции). */
  confidence: number | null;
  /** severity_score OpenProctorAI (calculate_severity) — справочно; сервер пересчитывает сам. */
  opSeverity: number;
}

export const VIOLATION_SPECS: Readonly<Record<OpViolationType, ViolationSpec>> = {
  phone_detected: { eventType: 'PHONE_DETECTED', detector: 'phone_object', confidence: null, opSeverity: 4 },
  object_detected: { eventType: 'BOOK_PAPER_DETECTED', detector: 'phone_object', confidence: null, opSeverity: 1 },
  multiple_faces: { eventType: 'MULTIPLE_FACES', detector: 'multiple_faces', confidence: 0.95, opSeverity: 5 },
  face_substitution: { eventType: 'IDENTITY_MISMATCH', detector: 'identity_drift', confidence: 0.8, opSeverity: 5 },
  face_missing: { eventType: 'FACE_MISSING', detector: 'face_presence', confidence: 0.5, opSeverity: 4 },
  gaze_away: { eventType: 'GAZE_AWAY', detector: 'gaze_proxy', confidence: 0.6, opSeverity: 1 },
  voice_detected: { eventType: 'VOICE_ACTIVITY', detector: 'voice_activity', confidence: 0.7, opSeverity: 3 },
  tab_switch: { eventType: 'TAB_HIDDEN', detector: 'browser_guard', confidence: 0.95, opSeverity: 2 },
};

export interface Violation {
  type: OpViolationType;
  atMs: number;
  confidence: number;
  /** details OpenProctorAI: класс предмета, причина переключения вкладки и т.п. */
  details?: string;
  payload?: Record<string, unknown>;
}

/** Коды предупреждений студенту (i18n в apps/web) — тексты OpenProctorAI в WARNING_MESSAGES. */
export type WarningCode =
  | 'phone'
  | 'smart_device'
  | 'forbidden_object'
  | 'unknown_object'
  | 'multiple_faces'
  | 'no_face'
  | 'face_mismatch'
  | 'look_at_camera'
  | 'verification_failed'
  | 'gaze_away'
  | 'face_check_failed'
  | 'tab_switch'
  | 'noise';

export const WARNING_MESSAGES: Readonly<Record<WarningCode, string>> = {
  phone: 'Обнаружен телефон (запрещённый предмет)',
  smart_device: 'Обнаружено смарт-устройство (запрещённый предмет)',
  forbidden_object: 'Обнаружен запрещённый предмет в руках',
  unknown_object: 'Обнаружен посторонний предмет',
  multiple_faces: '⚠️ ВНИМАНИЕ: Обнаружено несколько лиц! Это серьёзное нарушение.',
  no_face: 'Лицо не обнаружено',
  face_mismatch: 'Лицо не совпадает',
  look_at_camera: 'Внимание: посмотрите в камеру!',
  verification_failed: 'Не удалось выполнить верификацию',
  gaze_away: 'Отведение взгляда в сторону',
  face_check_failed: 'Не удалось проверить лицо',
  tab_switch: '⚠️ Переключение вкладки / потеря фокуса зафиксированы',
  noise: '🔊 Обнаружен посторонний шум или голос',
};

export interface WarningState {
  active: boolean;
  code: WarningCode | null;
  message: string | null;
  /** Подсказки детектора предметов: до трёх строк «class NN%». */
  hints: string[];
  /** До какого момента (мс, часы движка) предупреждение удерживается. */
  holdUntil: number;
}
