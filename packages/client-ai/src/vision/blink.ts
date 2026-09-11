/** Моргание по blendshapes MediaPipe (`eyeBlinkLeft`, `eyeBlinkRight`). */
export interface Blendshape {
  categoryName: string;
  score: number;
}

export interface BlinkState {
  left: number;
  right: number;
  /** Оба глаза закрыты (score ≥ threshold). */
  closed: boolean;
  score: number;
}

export function blinkFromBlendshapes(categories: ArrayLike<Blendshape>, threshold = 0.5): BlinkState {
  let left = 0;
  let right = 0;
  for (let i = 0; i < categories.length; i++) {
    const c = categories[i];
    if (c.categoryName === 'eyeBlinkLeft') left = c.score;
    else if (c.categoryName === 'eyeBlinkRight') right = c.score;
  }
  const score = (left + right) / 2;
  return { left, right, closed: left >= threshold && right >= threshold, score };
}

/** Eye aspect ratio по ландмаркам (fallback, если blendshapes выключены). */
export function eyeAspectRatio(lm: ArrayLike<{ x: number; y: number }>, eye: 'left' | 'right'): number {
  if (lm.length < 468) return 1;
  const [outer, inner, up1, low1, up2, low2] = eye === 'left' ? [33, 133, 160, 144, 158, 153] : [263, 362, 387, 373, 385, 380];
  const d = (a: number, b: number): number => Math.hypot(lm[a].x - lm[b].x, lm[a].y - lm[b].y);
  const horizontal = d(outer, inner);
  if (horizontal === 0) return 1;
  return (d(up1, low1) + d(up2, low2)) / (2 * horizontal);
}
