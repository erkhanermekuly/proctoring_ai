import type { EventType, Severity } from '@proctoring/contracts';
import type { EpisodeTrackerOptions } from './episode';
import { EpisodeTracker } from './episode';

export type EmissionPhase = 'open' | 'segment' | 'close' | 'instant';

/** Результат детектора до превращения в ClientProctoringEvent (см. events/factory.ts). */
export interface DetectorEmission {
  eventType: EventType;
  detector: string;
  phase: EmissionPhase;
  episodeId: string;
  segmentIndex: number;
  startedAtMs: number;
  endedAtMs: number | null;
  confidence: number;
  quality: number;
  /** Предложенная severity (в пределах severity_range каталога; при выходе — по умолчанию из каталога). */
  severity: Severity | null;
  payload: Record<string, unknown>;
}

export type EmissionHandler = (emission: DetectorEmission) => void;

export interface TrackerBinding {
  eventType: EventType;
  detector: string;
  emit: EmissionHandler;
  /** Severity сегмента по его характеристикам (по умолчанию — из каталога). */
  severityFor?: (durationMs: number, confidence: number, payload: Record<string, unknown>) => Severity | null;
}

/** Трекер эпизода, транслирующий open/segment/close в DetectorEmission. */
export function boundTracker(binding: TrackerBinding, options: Omit<EpisodeTrackerOptions, 'onOpen' | 'onSegment'>): EpisodeTracker {
  return new EpisodeTracker({
    ...options,
    onOpen: (open) =>
      binding.emit({
        eventType: binding.eventType,
        detector: binding.detector,
        phase: 'open',
        episodeId: open.episodeId,
        segmentIndex: 0,
        startedAtMs: open.startedAtMs,
        endedAtMs: null,
        confidence: open.confidence,
        quality: open.quality,
        severity: binding.severityFor?.(0, open.confidence, open.payload) ?? null,
        payload: open.payload,
      }),
    onSegment: (seg) =>
      binding.emit({
        eventType: binding.eventType,
        detector: binding.detector,
        phase: seg.final ? 'close' : 'segment',
        episodeId: seg.episodeId,
        segmentIndex: seg.segmentIndex,
        startedAtMs: seg.startedAtMs,
        endedAtMs: seg.endedAtMs,
        confidence: seg.confidence,
        quality: seg.quality,
        severity: binding.severityFor?.(seg.endedAtMs - seg.startedAtMs, seg.confidence, seg.payload) ?? null,
        payload: { ...seg.payload, duration_ms: Math.round(seg.endedAtMs - seg.startedAtMs), samples: seg.samples, segment_index: seg.segmentIndex, segment_final: seg.final },
      }),
  });
}

/** Мгновенное событие без эпизода (COPY_PASTE, SCREEN_SHARE_STOP, IDENTITY_MISMATCH …). */
export function instantEmission(
  eventType: EventType,
  detector: string,
  atMs: number,
  fields: Partial<Pick<DetectorEmission, 'confidence' | 'quality' | 'severity' | 'payload' | 'episodeId' | 'endedAtMs'>> = {},
): DetectorEmission {
  return {
    eventType,
    detector,
    phase: 'instant',
    episodeId: fields.episodeId ?? '',
    segmentIndex: 0,
    startedAtMs: atMs,
    endedAtMs: fields.endedAtMs === undefined ? atMs : fields.endedAtMs,
    confidence: fields.confidence ?? 1,
    quality: fields.quality ?? 1,
    severity: fields.severity ?? null,
    payload: fields.payload ?? {},
  };
}
