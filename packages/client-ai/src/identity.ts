/**
 * Face verification (ТЗ §12). Эталонный эмбеддинг живёт только в памяти сессии (не сохраняется, ТЗ §12, §22).
 * Низкое качество → 'retry' (не нарушение).
 *
 * `confidence` в результате — это **вероятность, что на кадре тот же человек**, а не уверенность в решении.
 * Сервер сравнивает её с порогом политики, поэтому смысл поля обязан быть одним для passed и failed:
 * раньше у failed «уверенность в отказе» росла вместе с непохожестью лиц, и чем сильнее отличался
 * самозванец, тем выше было число, которое сервер принимал за совпадение.
 *
 * Косинус переводится в вероятность калибровкой эмбеддера (Platt, своя у каждой версии модели,
 * хранится в manifest.json). Без калибровки используется сам косинус — это грубо, но честно.
 */
import { clamp01 } from './util/math';
import type { EmbedderCalibration } from './workers/protocol';

export type IdentityResult = 'passed' | 'failed' | 'retry';

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : 0;
}

export interface IdentityVerifyInput {
  reference: ArrayLike<number>;
  current: ArrayLike<number>;
  /** Порог политики на шкале вероятности «тот же человек». */
  threshold: number;
  quality: number;
  minQuality?: number;
  calibration?: EmbedderCalibration | null;
}

/** Вероятность «тот же человек» по косинусу эмбеддингов. */
export function matchScore(similarity: number, calibration?: EmbedderCalibration | null): number {
  if (!calibration) return clamp01(similarity);
  return 1 / (1 + Math.exp(-(calibration.a * similarity + calibration.b)));
}

export interface IdentityVerifyResult {
  result: IdentityResult;
  similarity: number;
  confidence: number;
  quality_score: number;
  reason: string | null;
}

export function verifyEmbedding(input: IdentityVerifyInput): IdentityVerifyResult {
  const quality = clamp01(input.quality);
  const minQuality = input.minQuality ?? 0.35;
  const similarity = cosineSimilarity(input.reference, input.current);
  if (quality < minQuality) return { result: 'retry', similarity, confidence: 0, quality_score: quality, reason: 'low_quality' };
  const threshold = clamp01(input.threshold);
  const score = matchScore(similarity, input.calibration);
  if (score >= threshold) return { result: 'passed', similarity, confidence: score, quality_score: quality, reason: null };
  // Узкая зона под порогом при среднем качестве — просим повторить, а не фиксируем несовпадение.
  if (threshold - score < 0.1 && quality < 0.6) return { result: 'retry', similarity, confidence: score, quality_score: quality, reason: 'borderline_low_quality' };
  return { result: 'failed', similarity, confidence: score, quality_score: quality, reason: 'below_threshold' };
}

/** Эталонный эмбеддинг в памяти (без персистентности). */
export class IdentityReference {
  private embedding: Float32Array | null = null;
  private createdAt: number | null = null;
  private version: string | null = null;

  set(embedding: Float32Array, modelVersion: string | null, nowMs: number): void {
    this.embedding = embedding;
    this.version = modelVersion;
    this.createdAt = nowMs;
  }

  get(): Float32Array | null {
    return this.embedding;
  }

  get has(): boolean {
    return this.embedding !== null;
  }

  get modelVersion(): string | null {
    return this.version;
  }

  get age(): number | null {
    return this.createdAt;
  }

  clear(): void {
    if (this.embedding) this.embedding.fill(0);
    this.embedding = null;
    this.createdAt = null;
    this.version = null;
  }
}
