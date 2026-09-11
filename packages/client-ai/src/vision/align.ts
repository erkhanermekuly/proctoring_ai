/**
 * Выравнивание лица для эмбеддера (ТЗ §12: face verification).
 *
 * ArcFace-подобные модели (в т.ч. MobileFaceNet) обучены на лицах, приведённых к каноническому
 * положению: глаза, нос и углы рта стоят в фиксированных точках кадра 112×112. Простой кроп по рамке
 * лица этого не даёт — на LFW он даёт AUC 0.931 и EER 14%, у разных людей средний косинус 0.43,
 * и самозванец проходит проверку. С выравниванием по пяти точкам — AUC 0.998 и EER 1.1%
 * (воспроизводится scripts/calibrate-face-embedder.py, результаты — в models/README.md).
 *
 * Выравнивание — преобразование подобия (масштаб, поворот, сдвиг) по методу Умеямы:
 * без сдвига пропорций лицо не искажается.
 */
/** Точка сетки MediaPipe в нормализованных координатах. */
export interface LandmarkLike {
  x: number;
  y: number;
}

/** Пять точек лица в нормализованных координатах кадра (0..1). */
export type FaceKeypoints = ReadonlyArray<readonly [number, number]>;

/** Канонический шаблон ArcFace для 112×112: левый глаз, правый глаз, нос, левый и правый угол рта. */
export const FACE_TEMPLATE_112: FaceKeypoints = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

// индексы MediaPipe Face Landmarker: центры радужек (есть при 478 точках), кончик носа, углы рта
const IRIS_A = 468;
const IRIS_B = 473;
const EYE_A: readonly [number, number] = [33, 133];
const EYE_B: readonly [number, number] = [362, 263];
const NOSE_TIP = 1;
const MOUTH_A = 61;
const MOUTH_B = 291;

function mid(lm: ArrayLike<LandmarkLike>, [i, j]: readonly [number, number]): [number, number] {
  return [(lm[i].x + lm[j].x) / 2, (lm[i].y + lm[j].y) / 2];
}

/**
 * Пять ключевых точек из сетки MediaPipe. Порядок — «левый/правый» по изображению, как в шаблоне:
 * так результат не зависит от того, как модель нумерует стороны лица.
 */
export function faceKeypoints(lm: ArrayLike<LandmarkLike>): FaceKeypoints | null {
  if (lm.length < 292) return null;
  const hasIris = lm.length >= 478;
  const eyeA: [number, number] = hasIris ? [lm[IRIS_A].x, lm[IRIS_A].y] : mid(lm, EYE_A);
  const eyeB: [number, number] = hasIris ? [lm[IRIS_B].x, lm[IRIS_B].y] : mid(lm, EYE_B);
  const mouthA: [number, number] = [lm[MOUTH_A].x, lm[MOUTH_A].y];
  const mouthB: [number, number] = [lm[MOUTH_B].x, lm[MOUTH_B].y];
  const [leftEye, rightEye] = eyeA[0] <= eyeB[0] ? [eyeA, eyeB] : [eyeB, eyeA];
  const [leftMouth, rightMouth] = mouthA[0] <= mouthB[0] ? [mouthA, mouthB] : [mouthB, mouthA];
  return [leftEye, rightEye, [lm[NOSE_TIP].x, lm[NOSE_TIP].y], leftMouth, rightMouth];
}

/**
 * Матрица подобия src → dst (Umeyama, 1991) в формате CanvasRenderingContext2D.setTransform(a, b, c, d, e, f):
 * x' = a·x + c·y + e, y' = b·x + d·y + f.
 */
export function similarityTransform(src: FaceKeypoints, dst: FaceKeypoints): [number, number, number, number, number, number] {
  const n = Math.min(src.length, dst.length);
  let msx = 0, msy = 0, mdx = 0, mdy = 0;
  for (let i = 0; i < n; i++) {
    msx += src[i][0]; msy += src[i][1]; mdx += dst[i][0]; mdy += dst[i][1];
  }
  msx /= n; msy /= n; mdx /= n; mdy /= n;
  // ковариация dstᵀ·src / n (2×2) и дисперсия src
  let c00 = 0, c01 = 0, c10 = 0, c11 = 0, varS = 0;
  for (let i = 0; i < n; i++) {
    const sx = src[i][0] - msx, sy = src[i][1] - msy;
    const dx = dst[i][0] - mdx, dy = dst[i][1] - mdy;
    c00 += dx * sx; c01 += dx * sy; c10 += dy * sx; c11 += dy * sy;
    varS += sx * sx + sy * sy;
  }
  c00 /= n; c01 /= n; c10 /= n; c11 /= n; varS /= n;
  // Для 2×2 оптимальный поворот и масштаб подобия выражаются в замкнутом виде:
  // угол θ = atan2(c10 − c01, c00 + c11), масштаб = (след(R·C)) / varS.
  const theta = Math.atan2(c10 - c01, c00 + c11);
  const cos = Math.cos(theta), sin = Math.sin(theta);
  const scale = varS > 0 ? (cos * (c00 + c11) + sin * (c10 - c01)) / varS : 1;
  const a = scale * cos, b = scale * sin;
  // R·s = [[a, −b], [b, a]]; сдвиг t = μd − sR·μs
  const e = mdx - (a * msx - b * msy);
  const f = mdy - (b * msx + a * msy);
  return [a, b, -b, a, e, f];
}

/** Применение матрицы к точке — для проверок и тестов. */
export function applyTransform(m: readonly number[], [x, y]: readonly [number, number]): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
