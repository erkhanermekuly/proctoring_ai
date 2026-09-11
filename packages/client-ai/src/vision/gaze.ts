/**
 * Gaze proxy по радужке (MediaPipe landmarks 468–477): смещение центра радужки относительно
 * уголков/век в долях (−1..1). Только слабый вспомогательный сигнал (ТЗ §13).
 */
export interface GazeProxy {
  /** Горизонтальное смещение: −1 (к внешнему краю левого глаза) … 1. */
  x: number;
  /** Вертикальное смещение: −1 (вверх) … 1 (вниз). */
  y: number;
  valid: boolean;
}

interface Point {
  x: number;
  y: number;
}

const LEFT = { outer: 33, inner: 133, upper: 159, lower: 145, iris: 468 };
const RIGHT = { inner: 362, outer: 263, upper: 386, lower: 374, iris: 473 };

function eyeOffset(lm: ArrayLike<Point>, left: number, right: number, upper: number, lower: number, iris: number): [number, number] | null {
  const width = lm[right].x - lm[left].x;
  const height = lm[lower].y - lm[upper].y;
  if (Math.abs(width) < 1e-6 || Math.abs(height) < 1e-6) return null;
  const hx = ((lm[iris].x - lm[left].x) / width - 0.5) * 2;
  const vy = ((lm[iris].y - lm[upper].y) / height - 0.5) * 2;
  return [hx, vy];
}

export function gazeProxy(landmarks: ArrayLike<Point>): GazeProxy {
  if (landmarks.length < 478) return { x: 0, y: 0, valid: false };
  const l = eyeOffset(landmarks, LEFT.outer, LEFT.inner, LEFT.upper, LEFT.lower, LEFT.iris);
  const r = eyeOffset(landmarks, RIGHT.inner, RIGHT.outer, RIGHT.upper, RIGHT.lower, RIGHT.iris);
  if (!l || !r) return { x: 0, y: 0, valid: false };
  const x = (l[0] + r[0]) / 2;
  const y = (l[1] + r[1]) / 2;
  return { x: clampUnit(x), y: clampUnit(y), valid: true };
}

function clampUnit(v: number): number {
  return v < -1 ? -1 : v > 1 ? 1 : v;
}
