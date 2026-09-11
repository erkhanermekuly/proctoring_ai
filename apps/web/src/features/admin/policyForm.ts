/**
 * Модель формы политики прокторинга (ТЗ §10, §14, §16, §22).
 * Диапазоны повторяют серверную валидацию apps/api/app/services/policies.py,
 * чтобы администратор видел ошибку до отправки запроса.
 */
import type { Policy } from './api';

export const DETECTORS = [
  'face_presence',
  'multiple_faces',
  'identity_drift',
  'head_pose',
  'gaze_proxy',
  'phone_object',
  'voice_activity',
  'multiple_speakers',
  'scene_quality',
  'browser_guard',
  'sensor_guard',
] as const;

/** Детекторы, несовместимые с частью accommodations (ТЗ §27): их отключение — штатный сценарий. */
export const ACCOMMODATION_SENSITIVE = new Set(['gaze_proxy', 'head_pose', 'voice_activity']);

export const MODES = ['MANUAL', 'HYBRID', 'FULL_AI', 'RECORDED_REVIEW'] as const;
export const LIVENESS = ['none', 'passive', 'active'] as const;
export const OFFLINE_POLICIES = ['continue', 'pause', 'terminate'] as const;
export const LOCKDOWN = ['web', 'seb'] as const;
export const BACKENDS = ['webgpu', 'wasm', 'cpu'] as const;
export const SECTIONS = ['thresholds', 'identity', 'evidence', 'offline', 'browser', 'privacy', 'inference'] as const;

export type Section = (typeof SECTIONS)[number];
export type SectionData = Record<string, unknown>;

export interface PolicyDraft {
  id?: string;
  name: string;
  mode: string;
  is_template: boolean;
  ai_profile_id: string | null;
  detectors: Record<string, boolean>;
  thresholds: SectionData;
  identity: SectionData;
  evidence: SectionData;
  offline: SectionData;
  browser: SectionData;
  privacy: SectionData;
  inference: SectionData;
  change_note?: string;
}

export interface FieldError {
  rule: 'required' | 'range' | 'order' | 'number' | 'empty';
  min?: number;
  max?: number;
}
export type PolicyErrors = Record<string, FieldError>;

/** Значения по умолчанию новой политики: Hybrid — режим по умолчанию (ТЗ §5). */
export function emptyPolicyDraft(): PolicyDraft {
  return {
    name: '',
    mode: 'HYBRID',
    is_template: false,
    ai_profile_id: null,
    detectors: Object.fromEntries(DETECTORS.map((d) => [d, d !== 'gaze_proxy' && d !== 'multiple_speakers'])),
    thresholds: { identity_threshold: 0.6 },
    identity: { face_verification: true, liveness: 'active', threshold: 0.6, periodic_minutes: 10, store_biometric_template: false },
    evidence: { pre_seconds: 8, post_seconds: 8, retention_days: 90, screen_clips: true, audio: true },
    offline: { policy: 'continue', grace_seconds: 300, heartbeat_seconds: 10 },
    browser: { require_fullscreen: true, require_screen_share: true, block_copy_paste: true, lockdown: 'web' },
    privacy: { live_video_allowed: true, screen_monitoring: true, store_biometric_template: false },
    inference: { min_fps: 2, max_fps: 10, backend_preference: ['webgpu', 'wasm', 'cpu'] },
  };
}

export function toDraft(p: Policy): PolicyDraft {
  const base = emptyPolicyDraft();
  return {
    id: p.id,
    name: p.name,
    mode: p.mode,
    is_template: p.is_template,
    ai_profile_id: p.ai_profile_id,
    detectors: { ...base.detectors, ...(p.detectors ?? {}) },
    thresholds: { ...(p.thresholds ?? {}) },
    identity: { ...(p.identity ?? {}) },
    evidence: { ...(p.evidence ?? {}) },
    offline: { ...(p.offline ?? {}) },
    browser: { ...(p.browser ?? {}) },
    privacy: { ...(p.privacy ?? {}) },
    inference: { ...(p.inference ?? {}) },
  };
}

export function toBody(d: PolicyDraft): Record<string, unknown> {
  return {
    name: d.name.trim(),
    mode: d.mode,
    detectors: d.detectors,
    thresholds: d.thresholds,
    identity: d.identity,
    evidence: d.evidence,
    offline: d.offline,
    browser: d.browser,
    privacy: d.privacy,
    inference: d.inference,
    ai_profile_id: d.ai_profile_id,
    is_template: d.is_template,
    ...(d.change_note ? { change_note: d.change_note } : {}),
  };
}

const num = (section: SectionData, key: string): number | undefined => {
  const v = section[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};

function range(errors: PolicyErrors, path: string, section: SectionData, key: string, min: number, max: number): void {
  const raw = section[key];
  if (raw === undefined || raw === null || raw === '') return;
  const v = num(section, key);
  if (v === undefined) {
    errors[path] = { rule: 'number' };
    return;
  }
  if (v < min || v > max) errors[path] = { rule: 'range', min, max };
}

/**
 * Проверка формы политики. Ключ ошибки — `секция.поле`,
 * диапазоны: evidence pre/post 5–10 с (ТЗ §16), inference 2–10 FPS (ТЗ §13).
 */
export function validatePolicyDraft(d: PolicyDraft): PolicyErrors {
  const errors: PolicyErrors = {};
  if (!d.name.trim()) errors.name = { rule: 'required' };

  range(errors, 'thresholds.identity_threshold', d.thresholds, 'identity_threshold', 0, 1);

  range(errors, 'identity.threshold', d.identity, 'threshold', 0, 1);
  range(errors, 'identity.periodic_minutes', d.identity, 'periodic_minutes', 0, 1440);

  range(errors, 'evidence.pre_seconds', d.evidence, 'pre_seconds', 5, 10);
  range(errors, 'evidence.post_seconds', d.evidence, 'post_seconds', 5, 10);
  range(errors, 'evidence.retention_days', d.evidence, 'retention_days', 1, 3650);

  range(errors, 'offline.grace_seconds', d.offline, 'grace_seconds', 0, 3600);
  range(errors, 'offline.heartbeat_seconds', d.offline, 'heartbeat_seconds', 1, 120);

  range(errors, 'inference.min_fps', d.inference, 'min_fps', 2, 10);
  range(errors, 'inference.max_fps', d.inference, 'max_fps', 2, 10);
  const minFps = num(d.inference, 'min_fps');
  const maxFps = num(d.inference, 'max_fps');
  if (minFps !== undefined && maxFps !== undefined && minFps > maxFps && !errors['inference.min_fps'] && !errors['inference.max_fps']) {
    errors['inference.min_fps'] = { rule: 'order' };
  }
  const backends = d.inference.backend_preference;
  if (Array.isArray(backends) && backends.length === 0) errors['inference.backend_preference'] = { rule: 'empty' };

  return errors;
}

export const hasErrors = (e: PolicyErrors): boolean => Object.keys(e).length > 0;
