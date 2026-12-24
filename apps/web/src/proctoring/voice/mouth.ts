/** Просвет губ по точкам MediaPipe Face Landmarker: одно число, точки лица никуда не передаются. */
import type { ScreenPose } from "../screenAttention";

const UPPER_LIP = 13;
const LOWER_LIP = 14;
const FOREHEAD = 10;
const CHIN = 152;
/** При большем повороте головы губы видны сбоку и измерение недостоверно, градусы. */
const MAX_YAW = 35;
const MAX_PITCH = 30;

interface Point {
  x: number;
  y: number;
}

/** Расстояние между губами / высота лица; null — губы достоверно не видны. */
export function mouthGap(points: readonly Point[] | undefined, width: number, height: number, pose: ScreenPose | undefined): number | null {
  if (!points || points.length <= CHIN || !pose) return null;
  if (Math.abs(pose.yaw) > MAX_YAW || Math.abs(pose.pitch) > MAX_PITCH) return null;
  const distance = (a: number, b: number) =>
    Math.hypot((points[a].x - points[b].x) * width, (points[a].y - points[b].y) * height);
  const face = distance(FOREHEAD, CHIN);
  const gap = distance(UPPER_LIP, LOWER_LIP) / face;
  return face > 0 && Number.isFinite(gap) ? gap : null;
}
