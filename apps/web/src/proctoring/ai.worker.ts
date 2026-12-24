/**
 * AI-воркер клиентского прокторинга (module worker, ADR-001: inference на устройстве
 * студента, на сервер уходят только нормализованные события).
 *
 * Протокол (docs/api/contracts.md):
 *   { type: "init", backend, objects? }      → { type: "ready", engine, models, capabilities }
 *                                             | { type: "unavailable", reason }
 *   { type: "frame", bitmap, timestampMs }   → { type: "observation", faceCount, confidence,
 *                                                 quality, objects, timestampMs, models }
 *
 * Цепочка движков:
 *   1. MediaPipe Tasks Vision (WASM + опционально GPU-делегат): BlazeFace (лица) и
 *      EfficientDet-Lite0 (телефон, книга). Модели и WASM отдаются с нашего origin.
 *   2. Браузерный `FaceDetector` (Shape Detection API) — только лица, без score.
 *   3. `unavailable` — воркер никогда не выдумывает наблюдения.
 */
import { FaceDetector, FaceLandmarker, FilesetResolver, ObjectDetector } from "@mediapipe/tasks-vision";

import { alignedFace } from "./identity/align";
import { usableForIdentity } from "./identity/usable";
import { screenPose, type ScreenPose } from "./screenAttention";
import { mouthGap } from "./voice/mouth";
import { LANDMARK_MODEL, FACE_MODEL, OBJECT_MODEL, SHAPE_DETECTION_VERSION, WASM_BASE_PATH } from "./aiModels";
import {
  largestFace,
  meanLuminance,
  monotonicTimestamp,
  qualityFromLuminance,
  summarizeFaces,
  summarizeObjects,
  type AiBackend,
  type AiEngine,
  type AiModelVersions,
  type AiWorkerRequest,
  type AiWorkerResponse,
  type DetectedObject,
  type FaceGeometry,
} from "./aiProtocol";

const SAMPLE_WIDTH = 64;
const SAMPLE_HEIGHT = 36;
/** Детектор предметов тяжелее лицевого: запускается не чаще, чем раз в этот интервал. */
const OBJECT_INTERVAL_MS = 700;
const FACE_MIN_CONFIDENCE = 0.5;
const OBJECT_SCORE_THRESHOLD = 0.5;

interface DetectedFaceLike {
  boundingBox: DOMRectReadOnly;
}

interface ShapeFaceDetectorLike {
  detect(source: ImageBitmapSource): Promise<DetectedFaceLike[]>;
}

interface ShapeFaceDetectorConstructor {
  new (options?: { maxDetectedFaces?: number; fastMode?: boolean }): ShapeFaceDetectorLike;
}

interface WorkerScope {
  FaceDetector?: ShapeFaceDetectorConstructor;
  addEventListener(type: "message", listener: (event: MessageEvent<AiWorkerRequest>) => void): void;
  postMessage(message: AiWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

interface Engine {
  kind: AiEngine;
  models: AiModelVersions;
  objectDetectorError?: string;
  detect(bitmap: ImageBitmap, timestampMs: number, quality: number): Promise<{
    faceCount: number;
    confidence: number;
    face: FaceGeometry | null;
    screenPose?: ScreenPose;
    mouthGap?: number | null;
    objects: DetectedObject[];
    objectsChecked: boolean;
  }>;
  close(): void;
}

let engine: Engine | null = null;
let backend: AiBackend = "cpu";
let sampler: OffscreenCanvasRenderingContext2D | null | undefined;
let initializing: Promise<void> | null = null;

function respond(message: AiWorkerResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function qualitySupported(): boolean {
  return typeof OffscreenCanvas !== "undefined";
}

function measureQuality(bitmap: ImageBitmap): number {
  if (!qualitySupported()) return 1;
  if (sampler === undefined) {
    sampler = new OffscreenCanvas(SAMPLE_WIDTH, SAMPLE_HEIGHT).getContext("2d", { willReadFrequently: true });
  }
  if (!sampler) return 1;
  sampler.drawImage(bitmap, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
  const { data } = sampler.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
  return qualityFromLuminance(meanLuminance(data));
}

/** GPU-делегат MediaPipe работает через WebGL2 в OffscreenCanvas; без него — CPU (WASM). */
function gpuAvailable(): boolean {
  if (typeof OffscreenCanvas === "undefined") return false;
  try {
    return new OffscreenCanvas(1, 1).getContext("webgl2") !== null;
  } catch {
    return false;
  }
}

async function createMediaPipeEngine(requested: AiBackend, withObjects: boolean, headPose: boolean, lips: boolean): Promise<Engine> {
  // useModule=true: в module worker нет importScripts, поэтому загружается ES-вариант
  // рантайма (vision_wasm_module_internal.js), иначе — "ModuleFactory not set".
  const fileset = await FilesetResolver.forVisionTasks(WASM_BASE_PATH, true);
  const delegates: Array<"GPU" | "CPU"> =
    requested !== "cpu" && gpuAvailable() ? ["GPU", "CPU"] : ["CPU"];
  let faces: FaceDetector | null = null;
  let lastError: unknown = null;
  for (const delegate of delegates) {
    try {
      faces = await FaceDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: FACE_MODEL.path, delegate },
        runningMode: "VIDEO",
        minDetectionConfidence: FACE_MIN_CONFIDENCE,
      });
      backend = delegate === "GPU" ? requested : "wasm";
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!faces) throw new Error(`Face detector failed: ${describe(lastError)}`);
  let objects: ObjectDetector | null = null;
  let objectDetectorError: string | undefined;
  if (withObjects) {
    // Детектор предметов запускается на CPU: он редкий и стабильный, а разделять один
    // WebGL-контекст между двумя графами не всегда поддерживается.
    try {
      // ES-модуль рантайма выполняется один раз на URL, а MediaPipe читает глобальный
      // ModuleFactory при создании каждой задачи: второй граф получает "ModuleFactory not
      // set". Отдельный URL (query) заставляет браузер выполнить загрузчик повторно.
      const objectFileset = {
        ...fileset,
        wasmLoaderPath: `${fileset.wasmLoaderPath}?task=objects`,
      };
      objects = await ObjectDetector.createFromOptions(objectFileset, {
        baseOptions: { modelAssetPath: OBJECT_MODEL.path, delegate: "CPU" },
        runningMode: "VIDEO",
        scoreThreshold: OBJECT_SCORE_THRESHOLD,
        maxResults: 8,
        categoryAllowlist: ["cell phone", "book"],
      });
    } catch (error) {
      objects = null;
      objectDetectorError = describe(error);
    }
  }
  let landmarks: FaceLandmarker | null = null;
  if (headPose || lips) {
    try {
      landmarks = await FaceLandmarker.createFromOptions(
        { ...fileset, wasmLoaderPath: `${fileset.wasmLoaderPath}?task=attention` },
        {
          baseOptions: { modelAssetPath: LANDMARK_MODEL.path, delegate: "CPU" },
          runningMode: "VIDEO",
          numFaces: 1,
          outputFaceBlendshapes: true,
          outputFacialTransformationMatrixes: true,
        },
      );
    } catch {
      // Keep the original face, object and head-turn detectors available.
      landmarks = null;
    }
  }
  let lastFaceTs: number | null = null;
  let lastObjectTs: number | null = null;
  let lastObjectRunAt = -Infinity;
  return {
    kind: "mediapipe",
    models: { face: FACE_MODEL.version, objects: objects ? OBJECT_MODEL.version : null },
    objectDetectorError,
    async detect(bitmap, timestampMs, quality) {
      const faceTs = monotonicTimestamp(timestampMs, lastFaceTs);
      lastFaceTs = faceTs;
      const faceResult = faces.detectForVideo(bitmap, faceTs);
      const summary = summarizeFaces(faceResult.detections, quality);
      // Ключевые точки самого крупного лица — для поворота головы и liveness (без изображения).
      const face = largestFace(faceResult.detections, bitmap.width, bitmap.height);
      let detected: DetectedObject[] = [];
      let objectsChecked = false;
      if (objects && timestampMs - lastObjectRunAt >= OBJECT_INTERVAL_MS) {
        const objectTs = monotonicTimestamp(timestampMs, lastObjectTs);
        lastObjectTs = objectTs;
        lastObjectRunAt = timestampMs;
        detected = summarizeObjects(objects.detectForVideo(bitmap, objectTs).detections);
        objectsChecked = true;
      }
      let pose: ScreenPose | undefined;
      let gap: number | null = null;
      if (landmarks && summary.faceCount === 1 && quality >= 0.3 && summary.confidence >= 0.6) {
        try {
          const result = landmarks.detectForVideo(bitmap, faceTs);
          pose = screenPose(result.facialTransformationMatrixes[0]?.data, result.faceBlendshapes[0]?.categories ?? []);
          if (lips) gap = mouthGap(result.faceLandmarks[0], bitmap.width, bitmap.height, pose);
        } catch {
          landmarks.close();
          landmarks = null;
        }
      }
      return {
        ...summary, face, screenPose: headPose ? pose : undefined, objects: detected, objectsChecked,
        ...(lips ? { mouthGap: gap } : {}),
      };
    },
    close() {
      landmarks?.close();
      faces.close();
      objects?.close();
    },
  };
}

function createShapeDetectionEngine(): Engine | null {
  const Ctor = "FaceDetector" in scope ? scope.FaceDetector : undefined;
  if (!Ctor) return null;
  const detector = new Ctor({ maxDetectedFaces: 4, fastMode: true });
  return {
    kind: "shape-detection",
    models: { face: SHAPE_DETECTION_VERSION, objects: null },
    async detect(bitmap, _timestampMs, quality) {
      const faces = await detector.detect(bitmap);
      // Shape Detection API не отдаёт score: уверенность выводится из качества сцены.
      const confidence = faces.length === 0 ? 0.4 + 0.5 * quality : 0.9 * (0.6 + 0.4 * quality);
      return { faceCount: faces.length, confidence, face: null, objects: [], objectsChecked: false };
    },
    close() {
      /* nothing to release */
    },
  };
}

async function handleInit(requested: AiBackend, withObjects: boolean, headPose: boolean, lips: boolean): Promise<void> {
  backend = requested;
  engine?.close();
  engine = null;
  const reasons: string[] = [];
  try {
    engine = await createMediaPipeEngine(requested, withObjects, headPose, lips);
  } catch (error) {
    reasons.push(`MediaPipe: ${describe(error)}`);
    try {
      engine = createShapeDetectionEngine();
      if (!engine) reasons.push("FaceDetector (Shape Detection API) is not available in this browser");
    } catch (error) {
      reasons.push(`FaceDetector: ${describe(error)}`);
    }
  }
  if (!engine) {
    respond({ type: "unavailable", reason: reasons.join("; ") });
    return;
  }
  respond({
    type: "ready",
    backend,
    engine: engine.kind,
    modelVersion: engine.models.face,
    models: engine.models,
    capabilities: {
      faceDetection: true,
      objectDetection: engine.models.objects !== null,
      quality: qualitySupported(),
    },
    objectDetectorError: engine.objectDetectorError,
  });
}

async function handleFrame(bitmap: ImageBitmap, timestampMs: number, crop = false): Promise<void> {
  try {
    if (initializing) await initializing;
    if (!engine) {
      respond({ type: "unavailable", reason: 'Detector is not initialised: send {type:"init"} first' });
      return;
    }
    const started = performance.now();
    const quality = measureQuality(bitmap);
    const result = await engine.detect(bitmap, timestampMs, quality);
    // Локальная сверка личности: лицо вырезается из этого же кадра и остаётся на устройстве.
    // Непригодный кадр (поворот головы, темнота, лицо у края) не вырезается вовсе.
    const usable = crop && usableForIdentity({ faceCount: result.faceCount, face: result.face, screenPose: result.screenPose, quality });
    const pixels = usable ? alignedFace(bitmap, result.face) : null;
    const faceCrop = pixels ? (pixels.buffer as ArrayBuffer) : null;
    respond({
      type: "observation",
      faceCount: result.faceCount,
      confidence: result.confidence,
      face: result.face,
      screenPose: result.screenPose,
      ...(result.mouthGap !== undefined ? { mouthGap: result.mouthGap } : {}),
      quality,
      objects: result.objects,
      objectsChecked: result.objectsChecked,
      timestampMs,
      modelVersion: engine.models.face,
      models: engine.models,
      inferenceMs: Math.round(performance.now() - started),
      ...(crop ? { faceCrop } : {}),
    }, faceCrop ? [faceCrop] : []);
  } catch (error) {
    respond({ type: "error", message: describe(error), timestampMs });
  } finally {
    bitmap.close();
  }
}

if (typeof self !== "undefined" && typeof scope.addEventListener === "function") {
  scope.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "init") {
      initializing = handleInit(message.backend, message.objects ?? true, message.headPose ?? false, message.lips ?? false).finally(() => {
        initializing = null;
      });
    } else if (message.type === "frame") {
      void handleFrame(message.bitmap, message.timestampMs, message.crop === true);
    }
  });
}
