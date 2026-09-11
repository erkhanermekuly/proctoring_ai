/**
 * Качество кадра (ТЗ §13 Scene quality): освещённость, контраст, размытие (Лапласиан),
 * доля лица в кадре. Низкое качество снижает confidence событий, а не повышает риск (§15).
 */
export interface FrameQuality {
  /** 0..1 — 1 = хорошее освещение. */
  lighting: number;
  /** 0..1 — контраст (std яркости / 64). */
  contrast: number;
  /** 0..1 — степень размытия, 1 = сильно размыто. */
  blur: number;
  /** Доля площади кадра, занятая лицом (0..1). */
  faceRatio: number;
  /** Средняя яркость 0..255. */
  meanLuma: number;
  /** Интегральная оценка качества 0..1. */
  score: number;
}

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameQualityOptions {
  /** Нормализованный bbox лица (0..1) для faceRatio. */
  faceBox?: FaceBox | null;
  /** Шаг субдискретизации пикселей. */
  step?: number;
  /** Нормировка отклика Лапласиана (эмпирическая). */
  sharpnessScale?: number;
}

export function frameQuality(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number, options: FrameQualityOptions = {}): FrameQuality {
  const step = Math.max(1, options.step ?? 4);
  const sharpnessScale = options.sharpnessScale ?? 10;
  const gw = Math.floor(width / step);
  const gh = Math.floor(height / step);
  if (gw < 3 || gh < 3) {
    return { lighting: 0, contrast: 0, blur: 1, faceRatio: 0, meanLuma: 0, score: 0 };
  }
  const gray = new Float32Array(gw * gh);
  let sum = 0;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const idx = ((gy * step) * width + gx * step) * 4;
      const l = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
      gray[gy * gw + gx] = l;
      sum += l;
    }
  }
  const n = gw * gh;
  const meanLuma = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i++) varSum += (gray[i] - meanLuma) ** 2;
  const std = Math.sqrt(varSum / n);
  let lapSum = 0;
  let lapCount = 0;
  for (let gy = 1; gy < gh - 1; gy++) {
    for (let gx = 1; gx < gw - 1; gx++) {
      const i = gy * gw + gx;
      const lap = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - gw] - gray[i + gw];
      lapSum += Math.abs(lap);
      lapCount++;
    }
  }
  const sharpness = lapCount > 0 ? lapSum / lapCount : 0;
  const lighting = lightingScore(meanLuma);
  const contrast = clamp01(std / 64);
  const blur = 1 - clamp01(sharpness / sharpnessScale);
  const faceBox = options.faceBox ?? null;
  const faceRatio = faceBox ? clamp01(Math.abs(faceBox.width * faceBox.height)) : 0;
  const faceFactor = faceBox ? 0.6 + 0.4 * clamp01(faceRatio / 0.04) : 1;
  const score = clamp01((0.55 * lighting + 0.25 * (1 - blur) + 0.2 * contrast) * faceFactor);
  return { lighting, contrast, blur, faceRatio, meanLuma, score };
}

/** Кусочно-линейная оценка освещённости: оптимум 80..180, ноль при ≤ 20 и ≥ 245. */
export function lightingScore(meanLuma: number): number {
  if (meanLuma <= 20 || meanLuma >= 245) return 0;
  if (meanLuma < 80) return (meanLuma - 20) / 60;
  if (meanLuma <= 180) return 1;
  return (245 - meanLuma) / 65;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
