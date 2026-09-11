/** Конфигурация движка (получается приложением из session.requirements, ТЗ §13, §16, §22; логика — ADR-022). */
import type { MonitorProbes } from './openproctor/monitor';
import type { OpenProctorModels } from './openproctor/models';

export interface EvidenceConfig {
  /** До события: OpenProctorAI держит 15 с. */
  preSeconds: number;
  /** После события: OpenProctorAI дописывает 5 с. */
  postSeconds: number;
}

export interface EngineConfig {
  modelsBaseUrl: string;
  sessionId: string;
  detectors: Record<string, boolean>;
  /** requirements.sensitivity (policy.sensitivity, зафиксирована на старте сессии). */
  sensitivity?: Record<string, unknown> | null;
  evidence?: Partial<EvidenceConfig>;
  clockOffsetMs: number;
  /** ai_models.code → version, зафиксированные при старте сессии (ТЗ §22). */
  modelVersions: Record<string, string>;
  lockdown?: string;
  blockCopyPaste?: boolean;
  locale?: string;
  requireFullscreen?: boolean;
  /** Последний подтверждённый seq сессии (для продолжения нумерации после reload). */
  initialSeq?: number;
  /** Хранить эталонный дескриптор лица в памяти для сверки во время экзамена (не на диске; ТЗ §12). */
  keepReferenceEmbedding?: boolean;
  /**
   * Мониторинг нарушений активен сразу после start(). Приложение запускает движок ещё на шаге идентификации
   * и включает мониторинг только на экзамене (как OpenProctorAI — view === 'exam'): до IN_PROGRESS сервер
   * события не принимает. По умолчанию true.
   */
  monitoring?: boolean;
  persistEvents?: boolean;
  // ---- расширения для тестов/встраивания
  /** Готовые модели вместо загрузки face-api.js / COCO-SSD. */
  models?: OpenProctorModels | null;
  /** Операции над кадром вместо реальных (тесты монитора). */
  probes?: MonitorProbes | null;
  document?: Document | null;
  window?: (Window & typeof globalThis) | null;
}

export type DetectorKey =
  | 'face_presence'
  | 'multiple_faces'
  | 'identity_drift'
  | 'head_pose'
  | 'gaze_proxy'
  | 'phone_object'
  | 'voice_activity'
  | 'multiple_speakers'
  | 'scene_quality'
  | 'browser_guard'
  | 'sensor_guard';

export const DETECTOR_KEYS: readonly DetectorKey[] = [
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
];

/** head_pose / multiple_speakers / scene_quality принимаются для совместимости политик, но в логике OpenProctorAI отдельно не используются. */
const DEFAULT_DETECTORS: Record<DetectorKey, boolean> = {
  face_presence: true,
  multiple_faces: true,
  identity_drift: true,
  head_pose: true,
  gaze_proxy: true,
  phone_object: true,
  voice_activity: true,
  multiple_speakers: false,
  scene_quality: false,
  browser_guard: true,
  sensor_guard: true,
};

export function resolveDetectors(map: Record<string, boolean> | undefined): Record<DetectorKey, boolean> {
  const out = { ...DEFAULT_DETECTORS };
  for (const key of DETECTOR_KEYS) if (map && typeof map[key] === 'boolean') out[key] = map[key];
  return out;
}

export const DEFAULT_EVIDENCE: Readonly<EvidenceConfig> = { preSeconds: 15, postSeconds: 5 };

export function resolveEvidence(input: Partial<EvidenceConfig> | undefined): EvidenceConfig {
  const pre = Number(input?.preSeconds);
  const post = Number(input?.postSeconds);
  return {
    preSeconds: Number.isFinite(pre) && pre > 0 ? pre : DEFAULT_EVIDENCE.preSeconds,
    postSeconds: Number.isFinite(post) && post > 0 ? post : DEFAULT_EVIDENCE.postSeconds,
  };
}

export const DEFAULT_MODEL_VERSIONS: Readonly<Record<string, string>> = {
  face_api: 'face_api-0.22.2',
  coco_ssd: 'coco_ssd-mobilenet_v2-2.2.2',
};

export function resolveModelVersions(input: Record<string, string> | undefined): Record<string, string> {
  return { ...DEFAULT_MODEL_VERSIONS, ...(input ?? {}) };
}
