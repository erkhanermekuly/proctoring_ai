/**
 * DetectorEmission → ClientProctoringEvent (ТЗ §13: detector, model_version, confidence, quality,
 * start/end, severity; §34: severity из каталога, в пределах severity_range).
 */
import type { ClientProctoringEvent, EventType, Severity } from '@proctoring/contracts';
import { EVENT_BY_TYPE } from '@proctoring/contracts';
import type { DetectorEmission } from '../detectors/types';
import { toIso } from '../util/clock';
import { uuid } from '../util/uuid';
import { round } from '../util/math';

/** Версии встроенных «моделей» без файлов: фиксируются в событиях как model_version. */
export const BUILTIN_MODEL_VERSIONS: Readonly<Record<string, string>> = {
  audio_rms: 'audio_rms-1.0',
};

/** Детектор → код модели (ai_models.code); логика и модели — OpenProctorAI (ADR-022). */
export const DETECTOR_MODEL_CODE: Readonly<Record<string, string | null>> = {
  face_presence: 'face_api',
  multiple_faces: 'face_api',
  head_pose: 'face_api',
  gaze_proxy: 'face_api',
  identity_drift: 'face_api',
  phone_object: 'coco_ssd',
  voice_activity: 'audio_rms',
  browser_guard: null,
  sensor_guard: null,
  manual: null,
};

export function modelVersionFor(detector: string, modelVersions: Readonly<Record<string, string>>): string | null {
  const code = DETECTOR_MODEL_CODE[detector];
  if (!code) return null;
  return modelVersions[code] ?? BUILTIN_MODEL_VERSIONS[code] ?? null;
}

/** Severity в пределах severity_range каталога; вне диапазона/null → значение по умолчанию. */
export function resolveSeverity(eventType: EventType, proposed: Severity | null | undefined): Severity {
  const def = EVENT_BY_TYPE[eventType];
  if (!def) return proposed ?? 'low';
  if (proposed && def.severity_range.includes(proposed)) return proposed;
  return def.severity;
}

export interface EventFactoryOptions {
  modelVersions: Readonly<Record<string, string>>;
  idFactory?: () => string;
}

export function emissionToEvent(emission: DetectorEmission, options: EventFactoryOptions): Omit<ClientProctoringEvent, 'seq'> {
  const def = EVENT_BY_TYPE[emission.eventType];
  return {
    client_event_id: (options.idFactory ?? uuid)(),
    event_type: emission.eventType,
    source: def?.source ?? 'client_ai',
    detector: emission.detector,
    model_version: modelVersionFor(emission.detector, options.modelVersions),
    confidence: round(clamp01(emission.confidence), 3),
    quality_score: round(clamp01(emission.quality), 3),
    severity: resolveSeverity(emission.eventType, emission.severity),
    started_at: toIso(emission.startedAtMs),
    ended_at: emission.endedAtMs === null ? null : toIso(emission.endedAtMs),
    payload: {
      ...emission.payload,
      ...(emission.episodeId ? { episode_id: emission.episodeId } : {}),
      phase: emission.phase,
      ...(emission.phase === 'segment' || emission.phase === 'close' ? { segment_index: emission.segmentIndex } : {}),
    },
  };
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
