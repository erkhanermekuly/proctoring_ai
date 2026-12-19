/**
 * Выравнивание лица под вход SFace: преобразование подобия (поворот, масштаб, сдвиг) по четырём
 * точкам BlazeFace — глаза, кончик носа, центр рта — к стандартному шаблону ArcFace 112×112.
 * Центр рта шаблона — середина между его уголками.
 */
import type { FaceGeometry } from "../aiProtocol";
import { CROP_SIZE } from "./identityModel";

export type Point = readonly [number, number];

/** Правый глаз человека (слева на кадре), левый глаз, кончик носа, центр рта. */
export const TEMPLATE: readonly Point[] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [56.1396, 92.2848],
];

/** x' = a·x − b·y + tx, y' = b·x + a·y + ty. */
export interface Similarity {
  a: number;
  b: number;
  tx: number;
  ty: number;
}

/** Минимальное расстояние между глазами в пикселях кадра: меньше — лицо слишком мелкое. */
export const MIN_EYE_DISTANCE = 24;

/** Наименьшие квадраты для преобразования подобия без отражения. */
export function estimateSimilarity(source: readonly Point[], target: readonly Point[]): Similarity | null {
  const count = Math.min(source.length, target.length);
  if (count < 2) return null;
  let sx = 0;
  let sy = 0;
  let tx = 0;
  let ty = 0;
  for (let index = 0; index < count; index += 1) {
    sx += source[index][0];
    sy += source[index][1];
    tx += target[index][0];
    ty += target[index][1];
  }
  sx /= count;
  sy /= count;
  tx /= count;
  ty /= count;
  let dot = 0;
  let cross = 0;
  let norm = 0;
  for (let index = 0; index < count; index += 1) {
    const x = source[index][0] - sx;
    const y = source[index][1] - sy;
    const u = target[index][0] - tx;
    const v = target[index][1] - ty;
    dot += x * u + y * v;
    cross += x * v - y * u;
    norm += x * x + y * y;
  }
  if (!(norm > 1e-9) || !Number.isFinite(dot) || !Number.isFinite(cross)) return null;
  const a = dot / norm;
  const b = cross / norm;
  return { a, b, tx: tx - (a * sx - b * sy), ty: ty - (b * sx + a * sy) };
}

export function applySimilarity(transform: Similarity, [x, y]: Point): Point {
  return [transform.a * x - transform.b * y + transform.tx, transform.b * x + transform.a * y + transform.ty];
}

/**
 * Четыре опорные точки лица в пикселях кадра или null, если геометрия непригодна: точек меньше
 * четырёх, лицо слишком мелкое либо перевёрнуто. Глаза упорядочиваются по положению на кадре.
 */
export function facePoints(face: FaceGeometry | null | undefined, width: number, height: number): Point[] | null {
  const points = face?.keypoints;
  if (!points || points.length < 4 || !(width > 0) || !(height > 0)) return null;
  const pixels = points.slice(0, 4).map((point) => [point.x * width, point.y * height] as Point);
  if (pixels.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) return null;
  const [first, second, nose, mouth] = pixels;
  const [left, right] = first[0] <= second[0] ? [first, second] : [second, first];
  if (Math.hypot(right[0] - left[0], right[1] - left[1]) < MIN_EYE_DISTANCE) return null;
  // Рот выше глаз — кадр перевёрнут или точки перепутаны.
  if (mouth[1] <= (left[1] + right[1]) / 2) return null;
  return [left, right, nose, mouth];
}

/** Преобразование кадра в выровненный фрагмент 112×112 или null для непригодного лица. */
export function alignment(face: FaceGeometry | null | undefined, width: number, height: number): Similarity | null {
  const points = facePoints(face, width, height);
  if (!points) return null;
  const transform = estimateSimilarity(points, TEMPLATE);
  if (!transform) return null;
  const scale = Math.hypot(transform.a, transform.b);
  // Лицо шире кадра или мельче ~28 px: сравнение по такому фрагменту ненадёжно.
  if (!(scale > CROP_SIZE / (4 * Math.max(width, height))) || !(scale < 4)) return null;
  return transform;
}

interface Canvas2D {
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  drawImage(image: CanvasImageSource, dx: number, dy: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): ImageData;
}

/** Выровненное лицо 112×112 в RGBA; кадр остаётся на устройстве. */
export function alignedFace(frame: ImageBitmap, face: FaceGeometry | null | undefined): Uint8ClampedArray | null {
  if (typeof OffscreenCanvas === "undefined") return null;
  const transform = alignment(face, frame.width, frame.height);
  if (!transform) return null;
  const canvas = new OffscreenCanvas(CROP_SIZE, CROP_SIZE);
  const context = canvas.getContext("2d", { willReadFrequently: true }) as Canvas2D | null;
  if (!context) return null;
  context.setTransform(transform.a, transform.b, -transform.b, transform.a, transform.tx, transform.ty);
  context.drawImage(frame, 0, 0);
  return context.getImageData(0, 0, CROP_SIZE, CROP_SIZE).data;
}
