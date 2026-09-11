/**
 * Геометрия лица по 68 точкам face-api.js — порт OpenProctorAI 1:1 (StudentDashboard.tsx, ADR-022):
 * сверка дескрипторов (евклидово расстояние < 0.6), отведение взгляда по смещению носа и глаз
 * относительно линии челюсти, EAR для blink-liveness.
 */

export interface Point {
  x: number;
  y: number;
}

export interface FaceLandmarks {
  jaw: Point[];
  nose: Point[];
  leftEye: Point[];
  rightEye: Point[];
}

export interface FaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FaceObservation {
  box: FaceBox;
  score: number;
  landmarks: FaceLandmarks | null;
  descriptor: Float32Array | null;
}

/** Порог сверки лиц OpenProctorAI (euclideanDistance < 0.6). */
export const FACE_MATCH_DISTANCE = 0.6;
/** Порог закрытого глаза для blink-liveness. */
export const BLINK_EAR_THRESHOLD = 0.28;

export function euclideanDistance(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const d = a[i]! - b[i]!;
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** Eye aspect ratio по 6 точкам глаза: (|p2−p6| + |p3−p5|) / (2·|p1−p4|). */
export function eyeAspectRatio(points: readonly Point[]): number {
  const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
  const p2p6 = dist(points[1]!, points[5]!);
  const p3p5 = dist(points[2]!, points[4]!);
  const p1p4 = dist(points[0]!, points[3]!);
  return (p2p6 + p3p5) / (2.0 * p1p4);
}

export interface GazeMeasure {
  away: boolean;
  headOffset: number;
  eyeOffset: number;
}

/**
 * Отведение взгляда: headOffset = |нос − центр челюсти| / ширина, eyeOffset = |центр глаз − центр челюсти| / ширина;
 * «в сторону», если любой из них выше порога.
 */
export function measureGaze(lm: FaceLandmarks, headOffsetThreshold: number, eyeOffsetThreshold: number): GazeMeasure | null {
  const { jaw, nose, leftEye, rightEye } = lm;
  if (!jaw.length || !nose.length || !leftEye.length || !rightEye.length) return null;
  const left = jaw[0]!.x;
  const right = jaw[jaw.length - 1]!.x;
  const width = Math.max(1, right - left);
  const noseTip = nose[Math.floor(nose.length / 2)]!.x;
  const faceCenter = (left + right) / 2;
  const headOffset = Math.abs((noseTip - faceCenter) / width);
  const eyeCenter = (eye: readonly Point[]): number => eye.reduce((sum, p) => sum + p.x, 0) / eye.length;
  const eyesCenter = (eyeCenter(leftEye) + eyeCenter(rightEye)) / 2;
  const eyeOffset = Math.abs((eyesCenter - faceCenter) / width);
  return { away: headOffset > headOffsetThreshold || eyeOffset > eyeOffsetThreshold, headOffset, eyeOffset };
}

export interface BlinkState {
  blinked: boolean;
  moved: boolean;
  wasClosed: boolean;
  lastCenter: Point | null;
}

export function newBlinkState(): BlinkState {
  return { blinked: false, moved: false, wasClosed: false, lastCenter: null };
}

/** Один шаг blink-liveness: моргание (закрыт → открыт) или смещение рамки лица больше 6 px. */
export function blinkStep(state: BlinkState, face: FaceObservation | null): BlinkState {
  if (!face?.landmarks) return state;
  const ear = (eyeAspectRatio(face.landmarks.leftEye) + eyeAspectRatio(face.landmarks.rightEye)) / 2;
  const center = { x: face.box.x + face.box.width / 2, y: face.box.y + face.box.height / 2 };
  let moved = state.moved;
  if (state.lastCenter) {
    const dx = Math.abs(center.x - state.lastCenter.x);
    const dy = Math.abs(center.y - state.lastCenter.y);
    if (dx + dy > 6) moved = true;
  }
  let { wasClosed, blinked } = state;
  if (ear < BLINK_EAR_THRESHOLD) wasClosed = true;
  else if (wasClosed) blinked = true;
  return { blinked, moved, wasClosed, lastCenter: center };
}
