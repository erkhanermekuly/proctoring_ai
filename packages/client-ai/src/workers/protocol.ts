/**
 * Протокол main thread ↔ Web Worker (ТЗ §13: inference в Worker/Worker Pool).
 * Тот же интерфейс `InferenceTask` выполняется inline в main thread, если Worker/OffscreenCanvas
 * недоступны (fallback) — поэтому классы задач не зависят от `self`/`postMessage`.
 */
import type { AiBackend } from '../backend';
import type { Detection } from '../objects/nms';
import type { HeadPose } from '../vision/pose';
import type { BlinkState } from '../vision/blink';
import type { GazeProxy } from '../vision/gaze';
import type { FaceBox, FrameQuality } from '../vision/quality';
import type { FaceKeypoints } from '../vision/align';

export type TaskKind = 'vision' | 'objects' | 'embedder';
export type TaskState = 'idle' | 'loading' | 'ready' | 'unavailable' | 'disposed';

export interface TaskInitConfig {
  kind: TaskKind;
  /** Базовый URL моделей: `${modelsBaseUrl}/<ai_models.code>/<version>/…` (см. models/README.md). */
  modelsBaseUrl: string;
  /** Версия модели (ai_models.version), зафиксированная на старте сессии (ТЗ §22). */
  modelVersion: string;
  backend: AiBackend;
  /** Явный каталог wasm-файлов (MediaPipe / onnxruntime); по умолчанию под modelsBaseUrl. */
  wasmBaseUrl?: string;
  numThreads?: number;
  options?: Record<string, number | string | boolean>;
}

export interface TaskReadyInfo {
  kind: TaskKind;
  modelVersion: string;
  backend: AiBackend;
  /** Фактический делегат/EP (GPU, CPU, webgpu, wasm…). */
  delegate: string;
  loadMs: number;
  inputSize?: number;
  /** Калибровка эмбеддера из manifest.json: косинус → вероятность «тот же человек». */
  calibration?: EmbedderCalibration | null;
}

/** Platt-калибровка: score = 1 / (1 + exp(−(a·cos + b))). Своя у каждой версии модели. */
export interface EmbedderCalibration {
  method: 'platt';
  a: number;
  b: number;
}

/** Кадр для inference: ImageBitmap (transfer в worker), ImageData (тесты/inline) или элемент (inline). */
export type FrameSource = ImageBitmap | ImageData | HTMLVideoElement | HTMLCanvasElement | OffscreenCanvas;

export interface FrameInput {
  frame: FrameSource;
  /** Монотонная метка кадра (мс) — MediaPipe VIDEO mode требует возрастания. */
  timestampMs: number;
  width: number;
  height: number;
}

export interface FaceObservation {
  /** Нормализованный bbox 0..1. */
  box: FaceBox;
  /** Пять точек лица (глаза, нос, углы рта), 0..1 — для выравнивания перед эмбеддером. */
  keypoints: FaceKeypoints | null;
  score: number;
  pose: HeadPose | null;
  blink: BlinkState | null;
  gaze: GazeProxy | null;
  landmarksCount: number;
}

export interface VisionResult {
  faces: FaceObservation[];
  quality: FrameQuality;
  timestampMs: number;
  inferenceMs: number;
}

export interface ObjectsResult {
  /** Детекции в пиксельных координатах исходного кадра. */
  detections: Detection[];
  timestampMs: number;
  inferenceMs: number;
}

export interface EmbedderInput extends FrameInput {
  /** Нормализованный bbox лица; null — весь кадр. */
  faceBox: FaceBox | null;
  /** Ключевые точки лица (0..1). Есть — лицо выравнивается по шаблону ArcFace; нет — кроп по bbox. */
  keypoints?: FaceKeypoints | null;
}

export interface EmbedderResult {
  /** L2-нормализованный эмбеддинг. */
  embedding: Float32Array;
  faceBox: FaceBox | null;
  /** Лицо было выровнено по ключевым точкам; без выравнивания эмбеддинг для сверки ненадёжен. */
  aligned: boolean;
  inferenceMs: number;
}

export type TaskInput = FrameInput | EmbedderInput;
export type TaskOutput = VisionResult | ObjectsResult | EmbedderResult;

export interface InferenceTask<I extends TaskInput = TaskInput, O extends TaskOutput = TaskOutput> {
  readonly kind: TaskKind;
  init(config: TaskInitConfig): Promise<TaskReadyInfo>;
  run(input: I): Promise<O>;
  dispose(): void;
}

/** Модель/рантайм недоступны: детектор переходит в `unavailable`, движок продолжает без него. */
export class ModelUnavailableError extends Error {
  readonly kind: TaskKind;
  constructor(kind: TaskKind, message: string) {
    super(message);
    this.name = 'ModelUnavailableError';
    this.kind = kind;
  }
}

// ---------------------------------------------------------------- сообщения

export interface InitMessage {
  type: 'init';
  id: number;
  config: TaskInitConfig;
}
export interface RunMessage {
  type: 'run';
  id: number;
  input: TaskInput;
}
export interface DisposeMessage {
  type: 'dispose';
  id: number;
}
export type WorkerRequest = InitMessage | RunMessage | DisposeMessage;

export interface ReadyMessage {
  type: 'ready';
  id: number;
  info: TaskReadyInfo;
}
export interface ResultMessage {
  type: 'result';
  id: number;
  output: TaskOutput;
  latencyMs: number;
}
export interface ErrorMessage {
  type: 'error';
  id: number;
  message: string;
  /** true — задача больше не пригодна (модель не загрузилась). */
  fatal: boolean;
}
export interface DisposedMessage {
  type: 'disposed';
  id: number;
}
export type WorkerResponse = ReadyMessage | ResultMessage | ErrorMessage | DisposedMessage;

/** Минимальный порт (DedicatedWorkerGlobalScope / MessagePort / мок в тестах). */
export interface MessagePortLike {
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<WorkerRequest>) => void): void;
}

export function transferablesOf(output: TaskOutput): Transferable[] {
  return 'embedding' in output ? [output.embedding.buffer as ArrayBuffer] : [];
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Подключает задачу к порту воркера: init / run / dispose → ready / result / error. */
export function attachTaskToPort(task: InferenceTask, port: MessagePortLike): void {
  port.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
      task.init(msg.config).then(
        (info) => port.postMessage({ type: 'ready', id: msg.id, info }),
        (error: unknown) => port.postMessage({ type: 'error', id: msg.id, message: errorMessage(error), fatal: true }),
      );
    } else if (msg.type === 'run') {
      const t0 = nowMs();
      task.run(msg.input).then(
        (output) => port.postMessage({ type: 'result', id: msg.id, output, latencyMs: nowMs() - t0 }, transferablesOf(output)),
        (error: unknown) => port.postMessage({ type: 'error', id: msg.id, message: errorMessage(error), fatal: error instanceof ModelUnavailableError }),
      );
      const frame = msg.input.frame;
      if (typeof ImageBitmap !== 'undefined' && frame instanceof ImageBitmap) frame.close();
    } else if (msg.type === 'dispose') {
      task.dispose();
      port.postMessage({ type: 'disposed', id: msg.id });
    }
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown error';
}
