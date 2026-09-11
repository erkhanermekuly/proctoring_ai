/** Конфигурация движка (получается приложением из session.requirements, ТЗ §13, §16, §22). */
import type { AiBackend } from './backend';
import type { WorkerFactories } from './workers/pool';
import type { InferenceTask, FrameSource } from './workers/protocol';

export interface EvidenceConfig {
  preSeconds: number;
  postSeconds: number;
  screenClips: boolean;
  audio: boolean;
}

export interface InferenceConfig {
  minFps: number;
  maxFps: number;
  backendPreference: string[];
}

export interface EngineConfig {
  modelsBaseUrl: string;
  sessionId: string;
  detectors: Record<string, boolean>;
  thresholds: Record<string, number>;
  /** profiles.json-подобный dict (через profileFromDict) либо {kind:'balanced'}; пусто → Balanced. */
  riskProfile: Record<string, unknown>;
  evidence: EvidenceConfig;
  inference: InferenceConfig;
  clockOffsetMs: number;
  /** ai_models.code → version, зафиксированные при старте сессии (ТЗ §22). */
  modelVersions: Record<string, string>;
  lockdown?: string;
  blockCopyPaste?: boolean;
  locale?: string;
  requireFullscreen?: boolean;
  /** Последний подтверждённый seq сессии (для продолжения нумерации после reload). */
  initialSeq?: number;
  /** Сигналы, отключённые для accommodations (ТЗ §27), например ['gaze_away','head_away']. */
  disabledSignals?: string[];
  /** Хранить эмбеддинг эталона в памяти для периодического identity drift (не на диске; ТЗ §12). */
  keepReferenceEmbedding?: boolean;
  /** Каждый N-й кадр — детекция объектов (дороже landmarks). */
  objectsEveryNthFrame?: number;
  persistEvents?: boolean;
  // ---- расширения для тестов/встраивания
  preferWorker?: boolean;
  workerFactories?: WorkerFactories | null;
  inlineTasks?: Partial<{ vision: () => InferenceTask; objects: () => InferenceTask; embedder: () => InferenceTask }>;
  /** Источник кадров вместо <video> (тесты, кастомный захват). */
  frameProvider?: (() => { frame: FrameSource; width: number; height: number } | null) | null;
  document?: Document | null;
  window?: (Window & typeof globalThis) | null;
  wasmBaseUrl?: string;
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

const DEFAULT_DETECTORS: Record<DetectorKey, boolean> = {
  face_presence: true,
  multiple_faces: true,
  identity_drift: true,
  head_pose: true,
  gaze_proxy: false,
  phone_object: true,
  voice_activity: true,
  multiple_speakers: false,
  scene_quality: true,
  browser_guard: true,
  sensor_guard: true,
};

export function resolveDetectors(map: Record<string, boolean> | undefined): Record<DetectorKey, boolean> {
  const out = { ...DEFAULT_DETECTORS };
  for (const key of DETECTOR_KEYS) if (map && typeof map[key] === 'boolean') out[key] = map[key];
  return out;
}

export interface ResolvedThresholds {
  faceMissingSeconds: number;
  multipleFacesSeconds: number;
  headAwaySeconds: number;
  headYawDeg: number;
  headPitchDeg: number;
  gazeAwaySeconds: number;
  gazeOffset: number;
  phoneConfirmationSeconds: number;
  objectConfirmFrames: number;
  objectMinScore: number;
  voiceActivitySeconds: number;
  multipleSpeakersSeconds: number;
  sceneQualitySeconds: number;
  sceneQualityScore: number;
  identityPeriodicMinutes: number;
  identityThreshold: number;
  identityMinQuality: number;
  calibrationSeconds: number;
}

const THRESHOLD_DEFAULTS: ResolvedThresholds = {
  faceMissingSeconds: 3,
  multipleFacesSeconds: 1.5,
  headAwaySeconds: 4,
  headYawDeg: 30,
  headPitchDeg: 25,
  gazeAwaySeconds: 6,
  gazeOffset: 0.35,
  phoneConfirmationSeconds: 2,
  objectConfirmFrames: 3,
  objectMinScore: 0.35,
  voiceActivitySeconds: 1,
  multipleSpeakersSeconds: 3,
  sceneQualitySeconds: 5,
  sceneQualityScore: 0.35,
  identityPeriodicMinutes: 10,
  identityThreshold: 0.6,
  identityMinQuality: 0.35,
  calibrationSeconds: 5,
};

/** Ключи API (snake_case, как в policy.thresholds) → внутренние. */
const THRESHOLD_KEYS: Record<keyof ResolvedThresholds, string> = {
  faceMissingSeconds: 'face_missing_seconds',
  multipleFacesSeconds: 'multiple_faces_seconds',
  headAwaySeconds: 'head_away_seconds',
  headYawDeg: 'head_yaw_deg',
  headPitchDeg: 'head_pitch_deg',
  gazeAwaySeconds: 'gaze_away_seconds',
  gazeOffset: 'gaze_offset',
  phoneConfirmationSeconds: 'phone_confirmation_seconds',
  objectConfirmFrames: 'object_confirm_frames',
  objectMinScore: 'object_min_score',
  voiceActivitySeconds: 'voice_activity_seconds',
  multipleSpeakersSeconds: 'multiple_speakers_seconds',
  sceneQualitySeconds: 'scene_quality_seconds',
  sceneQualityScore: 'scene_quality_score',
  identityPeriodicMinutes: 'identity_periodic_minutes',
  identityThreshold: 'identity_threshold',
  identityMinQuality: 'identity_min_quality',
  calibrationSeconds: 'calibration_seconds',
};

export function resolveThresholds(input: Record<string, number> | undefined): ResolvedThresholds {
  const out = { ...THRESHOLD_DEFAULTS };
  if (!input) return out;
  for (const key of Object.keys(THRESHOLD_KEYS) as (keyof ResolvedThresholds)[]) {
    const v = input[THRESHOLD_KEYS[key]];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[key] = v;
  }
  return out;
}

export function resolveBackendPreference(pref: string[] | undefined): AiBackend[] {
  const valid = (pref ?? []).filter((p): p is AiBackend => p === 'webgpu' || p === 'wasm' || p === 'cpu');
  return valid.length > 0 ? valid : ['webgpu', 'wasm', 'cpu'];
}

export const DEFAULT_MODEL_VERSIONS: Readonly<Record<string, string>> = {
  face_landmarker: 'face_landmarker-v1.0',
  object_detector: 'object_detector-1.0',
  face_embedder: 'face_embedder-1.0',
};

export function resolveModelVersions(input: Record<string, string> | undefined): Record<string, string> {
  return { ...DEFAULT_MODEL_VERSIONS, ...(input ?? {}) };
}
