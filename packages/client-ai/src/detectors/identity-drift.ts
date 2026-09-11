/** IDENTITY_MISMATCH: периодическая проверка личности (ТЗ §13 Identity drift, §12): низкое качество → retry, не нарушение. */
import { instantEmission, type EmissionHandler } from './types';
import { clamp01 } from '../util/math';

export interface IdentityObservation {
  /** Cosine similarity эмбеддингов эталона и текущего лица (−1..1). */
  similarity: number;
  /**
   * Откалиброванная вероятность «тот же человек» (0..1). Порог политики задан на этой шкале,
   * поэтому при наличии score сравнивается он; без калибровки — сырой косинус.
   */
  score?: number;
  quality: number;
  threshold: number;
  modelVersion?: string | null;
}

export interface IdentityDriftOptions {
  emit: EmissionHandler;
  /** Сколько подряд несовпадений нужно для события. */
  consecutiveMismatches?: number;
  /** Ниже этого качества проверка не засчитывается (нужен retry). */
  minQuality?: number;
}

export type IdentityCheckOutcome = 'match' | 'mismatch' | 'retry' | 'event';

export class IdentityDriftDetector {
  private streak = 0;
  private readonly needed: number;
  private readonly minQuality: number;
  private readonly emit: EmissionHandler;
  private lastOutcome: IdentityCheckOutcome | null = null;

  constructor(options: IdentityDriftOptions) {
    this.emit = options.emit;
    this.needed = Math.max(1, options.consecutiveMismatches ?? 2);
    this.minQuality = options.minQuality ?? 0.35;
  }

  get mismatchStreak(): number {
    return this.streak;
  }

  get last(): IdentityCheckOutcome | null {
    return this.lastOutcome;
  }

  observe(obs: IdentityObservation, nowMs: number): IdentityCheckOutcome {
    if (obs.quality < this.minQuality) return (this.lastOutcome = 'retry');
    const value = obs.score ?? obs.similarity;
    if (value >= obs.threshold) {
      this.streak = 0;
      return (this.lastOutcome = 'match');
    }
    this.streak++;
    if (this.streak < this.needed) return (this.lastOutcome = 'mismatch');
    this.streak = 0;
    // уверенность события — вероятность подмены: 1 − score, если калибровка есть
    const confidence = obs.score !== undefined ? clamp01(1 - obs.score) : clamp01(0.5 + (obs.threshold - obs.similarity) / Math.max(0.2, obs.threshold));
    this.emit(
      instantEmission('IDENTITY_MISMATCH', 'identity_drift', nowMs, {
        confidence,
        quality: clamp01(obs.quality),
        payload: { similarity: round3(obs.similarity), score: obs.score !== undefined ? round3(obs.score) : null, threshold: obs.threshold, consecutive: this.needed, model_version: obs.modelVersion ?? null },
      }),
    );
    return (this.lastOutcome = 'event');
  }

  reset(): void {
    this.streak = 0;
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
