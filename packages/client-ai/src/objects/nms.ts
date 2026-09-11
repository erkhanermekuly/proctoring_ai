import type { Box } from './letterbox';

export interface Detection {
  classId: number;
  className: string;
  score: number;
  box: Box;
}

export function boxArea(b: Box): number {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
}

export function iou(a: Box, b: Box): number {
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(a[2], b[2]);
  const iy2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter === 0) return 0;
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

/** Greedy NMS; при `perClass` подавление только внутри одного класса. */
export function nms<T extends Detection>(detections: T[], iouThreshold = 0.45, perClass = true): T[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: T[] = [];
  for (const det of sorted) {
    let suppressed = false;
    for (const k of kept) {
      if (perClass && k.classId !== det.classId) continue;
      if (iou(k.box, det.box) > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(det);
  }
  return kept;
}
