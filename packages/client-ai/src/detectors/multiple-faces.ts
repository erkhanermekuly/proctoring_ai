/** MULTIPLE_FACES: ≥ 2 лиц с temporal confirmation (ТЗ §13). */
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import { clamp01 } from '../util/math';

export interface MultipleFacesOptions {
  confirmSeconds: number;
  emit: EmissionHandler;
  releaseMs?: number;
  maxSegmentMs?: number;
}

export interface MultipleFacesObservation {
  /** Оценки уверенности по каждому найденному лицу (если модель их не даёт — 0.85). */
  faceScores: number[];
  quality: number;
}

export class MultipleFacesDetector {
  readonly tracker: EpisodeTracker;

  constructor(options: MultipleFacesOptions) {
    this.tracker = boundTracker(
      { eventType: 'MULTIPLE_FACES', detector: 'multiple_faces', emit: options.emit },
      { minDurationMs: options.confirmSeconds * 1000, minSamples: 2, releaseMs: options.releaseMs ?? 1000, maxSegmentMs: options.maxSegmentMs },
    );
  }

  update(obs: MultipleFacesObservation, nowMs: number): void {
    const active = obs.faceScores.length >= 2;
    const sorted = [...obs.faceScores].sort((a, b) => b - a);
    const confidence = active ? clamp01(sorted[1]) : 0;
    this.tracker.update(active, { confidence, quality: clamp01(obs.quality), payload: { face_count: obs.faceScores.length } }, nowMs);
  }

  tick(nowMs: number): void {
    this.tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    this.tracker.close(nowMs);
  }
}
