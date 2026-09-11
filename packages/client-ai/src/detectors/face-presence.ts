/** FACE_MISSING: лицо отсутствует дольше порога; при плохом освещении quality снижается (ТЗ §13, §15). */
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import { clamp01 } from '../util/math';

export interface FaceFrameObservation {
  faces: number;
  /** Качество кадра 0..1 (frameQuality().score). */
  quality: number;
}

export interface FacePresenceOptions {
  missingSeconds: number;
  emit: EmissionHandler;
  releaseMs?: number;
  maxSegmentMs?: number;
}

export class FacePresenceDetector {
  readonly tracker: EpisodeTracker;
  private lastQuality = 1;

  constructor(options: FacePresenceOptions) {
    this.tracker = boundTracker(
      { eventType: 'FACE_MISSING', detector: 'face_presence', emit: options.emit },
      { minDurationMs: options.missingSeconds * 1000, releaseMs: options.releaseMs ?? 700, maxSegmentMs: options.maxSegmentMs },
    );
  }

  update(obs: FaceFrameObservation, nowMs: number): void {
    this.lastQuality = clamp01(obs.quality);
    const missing = obs.faces === 0;
    // Уверенность, что лицо действительно отсутствует, растёт с качеством кадра: в темноте модель могла просто не найти лицо.
    const confidence = 0.5 + 0.5 * this.lastQuality;
    this.tracker.update(missing, { confidence, quality: this.lastQuality, payload: { face_count: obs.faces } }, nowMs);
  }

  tick(nowMs: number): void {
    this.tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    this.tracker.close(nowMs);
  }
}
