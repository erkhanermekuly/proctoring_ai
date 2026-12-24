/**
 * Протокол обмена с AI-воркером (`ai.worker.ts`), см. docs/api/contracts.md, раздел
 * «Клиентские модули». Чистые функции (оценка качества кадра, свёртка детекций в
 * наблюдение) вынесены сюда, чтобы их можно было тестировать без окружения воркера.
 */
import { OBJECT_LABELS } from "./aiModels";

export type AiBackend = "webgpu" | "wasm" | "cpu";
export type AiEngine = "mediapipe" | "shape-detection";

export interface AiInitRequest {
  type: "init";
  backend: AiBackend;
  /** Отключить детектор предметов (например, политикой экзамена). */
  objects?: boolean;
  headPose?: boolean;
  /** Измерять просвет губ (для события «посторонний голос»). */
  lips?: boolean;
}

export interface AiFrameRequest {
  type: "frame";
  bitmap: ImageBitmap;
  timestampMs: number;
  /**
   * Вернуть выровненное лицо 112×112 для локальной сверки личности (LOCAL_ONLY): фрагмент
   * вырезается из того же кадра, по которому найдены ключевые точки, и не покидает устройство.
   */
  crop?: boolean;
}

export type AiWorkerRequest = AiInitRequest | AiFrameRequest;

export interface AiCapabilities {
  faceDetection: boolean;
  objectDetection: boolean;
  /** Оценка освещённости кадра доступна (есть OffscreenCanvas). */
  quality: boolean;
}

export interface AiModelVersions {
  face: string;
  objects: string | null;
}

export interface AiReadyMessage {
  type: "ready";
  backend: AiBackend;
  engine: AiEngine;
  /** Версия основной (лицевой) модели — для обратной совместимости. */
  modelVersion: string;
  models: AiModelVersions;
  capabilities: AiCapabilities;
  /** Почему детектор предметов не поднялся (диагностика; лица при этом работают). */
  objectDetectorError?: string;
}

export interface DetectedObject {
  label: "phone" | "book";
  confidence: number;
}

/** Точка лица в нормированных координатах кадра [0; 1] (x — слева направо, без зеркала). */
export interface FaceKeypoint {
  x: number;
  y: number;
}

/**
 * Геометрия самого крупного лица кадра (BlazeFace): рамка и 6 ключевых точек —
 * правый глаз, левый глаз (глаза самого человека), кончик носа, рот, правое и левое ухо.
 */
export interface FaceGeometry {
  box: { x: number; y: number; width: number; height: number };
  keypoints: FaceKeypoint[];
  score: number;
}

export interface AiObservationMessage {
  type: "observation";
  faceCount: number;
  /** Самое крупное лицо (для оценки поворота головы и liveness); null — лиц нет/недоступно. */
  face?: FaceGeometry | null;
  screenPose?: import("./screenAttention").ScreenPose;
  /** Просвет губ / высота лица (по запросу `lips`); null — губы достоверно не видны. */
  mouthGap?: number | null;
  /** Уверенность детектора лиц (max score) либо оценка достоверности «лица нет». */
  confidence: number;
  quality: number;
  /** Предметы на кадре; пусто, если детектор предметов недоступен или не запускался. */
  objects: DetectedObject[];
  /** Детектор предметов отработал на этом кадре (иначе `objects` не несёт информации). */
  objectsChecked: boolean;
  timestampMs: number;
  modelVersion: string;
  models: AiModelVersions;
  inferenceMs: number;
  /** RGBA 112×112 единственного лица кадра (только по запросу `crop`); null — лицо непригодно. */
  faceCrop?: ArrayBuffer | null;
}

export interface AiUnavailableMessage {
  type: "unavailable";
  reason: string;
}

export interface AiErrorMessage {
  type: "error";
  message: string;
  timestampMs?: number;
}

export type AiWorkerResponse = AiReadyMessage | AiObservationMessage | AiUnavailableMessage | AiErrorMessage;

export type WorkerObservation = Omit<AiObservationMessage, "type">;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Средняя яркость RGBA-буфера (Rec. 709 luma) в диапазоне [0, 1]. */
export function meanLuminance(rgba: ArrayLike<number>): number {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return 0;
  let total = 0;
  for (let index = 0; index < pixels * 4; index += 4) {
    total += 0.2126 * rgba[index] + 0.7152 * rgba[index + 1] + 0.0722 * rgba[index + 2];
  }
  return total / (pixels * 255);
}

/**
 * Качество сцены по средней яркости: [0.25; 0.75] — 1.0, ниже 0.05 (темнота) и выше
 * 0.95 (пересвет) — 0, между — линейно.
 */
export function qualityFromLuminance(mean: number): number {
  if (!Number.isFinite(mean)) return 0;
  const value = clamp01(mean);
  if (value < 0.25) return clamp01((value - 0.05) / 0.2);
  if (value > 0.75) return clamp01((0.95 - value) / 0.2);
  return 1;
}

/** Минимальная форма детекции MediaPipe, нужная для свёртки. */
export interface DetectionLike {
  categories: Array<{ score: number; categoryName?: string }>;
  boundingBox?: { originX: number; originY: number; width: number; height: number };
  keypoints?: Array<{ x: number; y: number }>;
}

/** Самое крупное лицо: рамка переводится в доли кадра, ключевые точки уже нормированы. */
export function largestFace(
  detections: readonly DetectionLike[],
  frameWidth: number,
  frameHeight: number,
): FaceGeometry | null {
  if (frameWidth <= 0 || frameHeight <= 0) return null;
  let best: FaceGeometry | null = null;
  for (const detection of detections) {
    const box = detection.boundingBox;
    if (!box || !detection.keypoints || detection.keypoints.length < 3) continue;
    const geometry: FaceGeometry = {
      box: {
        x: clamp01(box.originX / frameWidth),
        y: clamp01(box.originY / frameHeight),
        width: clamp01(box.width / frameWidth),
        height: clamp01(box.height / frameHeight),
      },
      keypoints: detection.keypoints.map((point) => ({ x: clamp01(point.x), y: clamp01(point.y) })),
      score: clamp01(detection.categories[0]?.score ?? 0),
    };
    if (!best || geometry.box.width * geometry.box.height > best.box.width * best.box.height) best = geometry;
  }
  return best;
}

/**
 * Прокси рыскания (yaw) головы: смещение кончика носа от середины глаз в межзрачковых
 * расстояниях. ≈0 — лицо к камере; знак — сторона поворота (в незеркальном кадре
 * положительное значение — поворот к левому плечу человека). null — точек недостаточно.
 */
export function yawProxy(face: FaceGeometry | null | undefined): number | null {
  if (!face || face.keypoints.length < 3) return null;
  const [rightEye, leftEye, nose] = face.keypoints;
  const interocular = Math.abs(leftEye.x - rightEye.x);
  if (interocular < 0.01) return null;
  return (nose.x - (rightEye.x + leftEye.x) / 2) / interocular;
}

/** Число лиц и уверенность: score лучшей детекции, а при отсутствии лиц — по качеству. */
export function summarizeFaces(
  detections: readonly DetectionLike[],
  quality: number,
): { faceCount: number; confidence: number } {
  const scores = detections.map((detection) => detection.categories[0]?.score ?? 0);
  const faceCount = scores.length;
  if (faceCount === 0) {
    // «Лица нет» в тёмном кадре менее достоверно, чем при нормальном свете.
    return { faceCount, confidence: clamp01(0.4 + 0.5 * quality) };
  }
  return { faceCount, confidence: clamp01(Math.max(...scores)) };
}

/** Детекции COCO-классов → предметы, значимые для прокторинга (лучший score на метку). */
export function summarizeObjects(detections: readonly DetectionLike[]): DetectedObject[] {
  const best = new Map<"phone" | "book", number>();
  for (const detection of detections) {
    for (const category of detection.categories) {
      const label = OBJECT_LABELS[(category.categoryName ?? "").toLowerCase()];
      if (!label) continue;
      best.set(label, Math.max(best.get(label) ?? 0, clamp01(category.score)));
    }
  }
  return [...best.entries()].map(([label, confidence]) => ({ label, confidence }));
}

/**
 * Монотонные метки времени для `detectForVideo`: MediaPipe требует строгого роста,
 * а часы основного потока могут «прыгнуть» назад (NTP, смена вкладки).
 */
export function monotonicTimestamp(candidate: number, previous: number | null): number {
  if (previous === null) return candidate;
  return candidate > previous ? candidate : previous + 1;
}
