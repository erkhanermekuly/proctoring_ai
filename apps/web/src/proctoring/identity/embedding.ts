/**
 * Признаки лица и решение о совпадении. Величина сходства используется только внутри воркера:
 * наружу уходит решение, а в сеть — ничего (событие IDENTITY_MISMATCH не несёт чисел).
 */
import { CROP_SIZE, EMBEDDING_SIZE, MATCH_THRESHOLD } from "./identityModel";

export type IdentityDecision = "MATCH" | "MISMATCH" | "UNUSABLE" | "UNAVAILABLE";

const PIXELS = CROP_SIZE * CROP_SIZE;

/** RGBA 112×112 → вход SFace: плоскости R, G, B со значениями 0…255 (как в OpenCV). */
export function tensorData(rgba: Uint8ClampedArray | Uint8Array): Float32Array {
  if (rgba.length !== PIXELS * 4) throw new Error("Aligned face must be 112x112 RGBA");
  const data = new Float32Array(PIXELS * 3);
  for (let index = 0; index < PIXELS; index += 1) {
    data[index] = rgba[index * 4];
    data[PIXELS + index] = rgba[index * 4 + 1];
    data[2 * PIXELS + index] = rgba[index * 4 + 2];
  }
  return data;
}

export function normalize(values: ArrayLike<number>): Float32Array {
  const result = new Float32Array(values.length);
  let norm = 0;
  for (let index = 0; index < values.length; index += 1) norm += values[index] * values[index];
  norm = Math.sqrt(norm) || 1;
  for (let index = 0; index < values.length; index += 1) result[index] = values[index] / norm;
  return result;
}

/** Косинусное сходство двух нормированных векторов. */
export function cosine(left: ArrayLike<number>, right: ArrayLike<number>): number {
  let dot = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) dot += left[index] * right[index];
  return dot;
}

export function isEmbedding(value: ArrayLike<number> | null | undefined): value is Float32Array {
  if (!value || value.length !== EMBEDDING_SIZE) return false;
  for (let index = 0; index < value.length; index += 1) if (!Number.isFinite(value[index])) return false;
  return true;
}

/**
 * Шаблон из нескольких кадров: нормированное среднее. Кадры должны быть одним человеком —
 * каждая пара согласована не хуже порога; иначе null (снимки делаются заново).
 */
export function buildTemplate(samples: readonly Float32Array[], threshold = MATCH_THRESHOLD): Float32Array | null {
  if (samples.length === 0 || !samples.every(isEmbedding)) return null;
  for (let left = 0; left < samples.length; left += 1) {
    for (let right = left + 1; right < samples.length; right += 1) {
      if (cosine(samples[left], samples[right]) < threshold) return null;
    }
  }
  const mean = new Float32Array(EMBEDDING_SIZE);
  for (const sample of samples) for (let index = 0; index < EMBEDDING_SIZE; index += 1) mean[index] += sample[index];
  return normalize(mean);
}

export function decide(similarity: number, threshold = MATCH_THRESHOLD): "MATCH" | "MISMATCH" {
  return similarity >= threshold ? "MATCH" : "MISMATCH";
}

/** Временные признаки затираются сразу после использования. */
export function wipe(...buffers: Array<{ fill(value: number): unknown } | null | undefined>): void {
  for (const buffer of buffers) buffer?.fill(0);
}
