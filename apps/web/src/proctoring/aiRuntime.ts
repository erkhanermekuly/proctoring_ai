/**
 * Основной поток клиентского AI (ADR-001): выбор backend, запуск воркера
 * (`ai.worker.ts`), захват кадров с адаптивным FPS (2–10) и передача наблюдений во
 * временные детекторы: `FaceTemporalDetector` (FACE_MISSING / MULTIPLE_FACES) и
 * `ObjectTemporalDetector` (PHONE_DETECTED / BOOK_PAPER_DETECTED). Ни одно событие не
 * создаётся по одному кадру — только после подтверждения во времени.
 */
import type { ClientEvent, ProctoringEventType } from "./events";
import { FaceTemporalDetector } from "./faceTemporal";
import { HeadPoseTemporalDetector, type HeadPoseOptions } from "./headPoseTemporal";
import { ObjectTemporalDetector } from "./objectTemporal";
import type {
  AiBackend,
  AiCapabilities,
  AiEngine,
  AiModelVersions,
  AiWorkerRequest,
  AiWorkerResponse,
  WorkerObservation,
} from "./aiProtocol";
import { yawProxy } from "./aiProtocol";

export type { AiBackend, AiCapabilities, AiEngine, AiModelVersions, WorkerObservation } from "./aiProtocol";

export async function selectAiBackend(): Promise<AiBackend> {
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  if (gpu) {
    try { if (await gpu.requestAdapter()) return "webgpu"; } catch { /* fallback */ }
  }
  return typeof WebAssembly === "object" ? "wasm" : "cpu";
}

export function createAiWorker(): Worker {
  return new Worker(new URL("./ai.worker.ts", import.meta.url), {
    type: "module",
    name: "client-ai-worker",
  });
}

export type PipelineStatus = "stopped" | "starting" | "ready" | "unavailable";

export interface PipelineReadyInfo {
  backend: AiBackend;
  engine: AiEngine;
  models: AiModelVersions;
  capabilities: AiCapabilities;
}

export interface ClientAiPipelineOptions {
  /** Видеоэлемент с камерой или её видеодорожка (для дорожки создаётся скрытый `<video>`). */
  source: HTMLVideoElement | MediaStreamTrack;
  emit: (event: ClientEvent) => void;
  /** Отправленный эпизод всё ещё длится (кадр с нарушением): клип evidence продлевается. */
  onEpisode?: (type: ProctoringEventType, timestampMs: number) => void;
  backend?: AiBackend;
  /** Детектор предметов (телефон, книга); по умолчанию включён. */
  detectObjects?: boolean;
  /** События FACE_MISSING / MULTIPLE_FACES (детектор политики `face`); по умолчанию включены. */
  detectFaces?: boolean;
  /** HEAD_AWAY с индивидуальной калибровкой (детектор политики `head_pose`). */
  detectHeadPose?: boolean;
  headPose?: HeadPoseOptions;
  /** Измерять просвет губ (`mouthGap` в наблюдении). */
  trackLips?: boolean;
  /** Границы адаптивного FPS (по умолчанию 2–10). */
  minFps?: number;
  maxFps?: number;
  /** Пороги временного подтверждения FACE_MISSING / MULTIPLE_FACES. */
  missingMs?: number;
  multipleMs?: number;
  /** Подтверждение предметов: длительность и минимальный score. */
  objectConfirmationMs?: number;
  objectMinConfidence?: number;
  phoneConfirmationMs?: number;
  createWorker?: () => Worker;
  onObservation?: (observation: WorkerObservation) => void;
  onStatus?: (status: PipelineStatus, reason?: string) => void;
  onReady?: (info: PipelineReadyInfo) => void;
}

const DEFAULT_MIN_FPS = 2;
const DEFAULT_MAX_FPS = 10;
const INITIAL_FPS = 5;
/** Кадр без ответа воркера дольше этого времени считается потерянным, захват продолжается. */
const FRAME_TIMEOUT_MS = 2_000;
/** Загрузка WASM и моделей: дольше этого — считаем движок недоступным. */
const INIT_TIMEOUT_MS = 45_000;
const DEFAULT_OBJECT_CONFIRMATION_MS = 1_500;
const DEFAULT_OBJECT_MIN_CONFIDENCE = 0.6;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export class ClientAiPipeline {
  private currentStatus: PipelineStatus = "stopped";
  private currentReason: string | undefined;
  private worker: Worker | null = null;
  private faces: FaceTemporalDetector | null = null;
  private headPose: HeadPoseTemporalDetector | null = null;
  private objects: ObjectTemporalDetector | null = null;
  private video: HTMLVideoElement | null = null;
  private ownsVideo = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private frameSentAt: number | null = null;
  private intervalMs = 1_000 / INITIAL_FPS;
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readyInfo: PipelineReadyInfo | null = null;
  /** Ожидающие выровненного лица для локальной сверки (LOCAL_ONLY). */
  private cropWaiters: Array<(crop: ArrayBuffer | null) => void> = [];
  private cropPending = false;

  constructor(private readonly options: ClientAiPipelineOptions) {
    this.minIntervalMs = 1_000 / (options.maxFps ?? DEFAULT_MAX_FPS);
    this.maxIntervalMs = 1_000 / (options.minFps ?? DEFAULT_MIN_FPS);
    this.intervalMs = clamp(this.intervalMs, this.minIntervalMs, this.maxIntervalMs);
  }

  get status(): PipelineStatus {
    return this.currentStatus;
  }

  /** Студент нажал клавишу: наклон головы к клавиатуре не считается отклонением. */
  noteTyping(timestampMs: number): void {
    this.headPose?.noteTyping(timestampMs);
  }

  /** Причина статуса `unavailable`. */
  get reason(): string | undefined {
    return this.currentReason;
  }

  /** Движок, модели и возможности после `ready`. */
  get info(): PipelineReadyInfo | null {
    return this.readyInfo;
  }

  /** Текущая частота кадров, отправляемых в воркер. */
  get fps(): number {
    return 1_000 / this.intervalMs;
  }

  async start(): Promise<void> {
    if (!this.hasStatus("stopped")) return;
    this.setStatus("starting");
    const backend = this.options.backend ?? (await selectAiBackend());
    // stop() мог быть вызван во время await — тогда запуск отменяется.
    if (!this.hasStatus("starting")) return;
    const worker = (this.options.createWorker ?? createAiWorker)();
    this.worker = worker;
    worker.addEventListener("message", this.handleMessage);
    worker.addEventListener("error", this.handleWorkerError);
    this.video = await this.prepareSource();
    if (!this.hasStatus("starting")) return;
    this.initTimer = setTimeout(() => {
      if (this.hasStatus("starting")) {
        this.clearTimer();
        this.setStatus("unavailable", "AI engine did not initialise in time");
      }
    }, INIT_TIMEOUT_MS);
    worker.postMessage({
      type: "init",
      backend,
      objects: this.options.detectObjects ?? true,
      headPose: this.options.detectHeadPose ?? false,
      ...(this.options.trackLips ? { lips: true } : {}),
    } satisfies AiWorkerRequest);
  }

  stop(): void {
    this.clearTimer();
    this.clearInitTimer();
    if (this.worker) {
      this.worker.removeEventListener("message", this.handleMessage);
      this.worker.removeEventListener("error", this.handleWorkerError);
      this.worker.terminate();
      this.worker = null;
    }
    if (this.video && this.ownsVideo) {
      this.video.pause();
      this.video.srcObject = null;
    }
    this.video = null;
    this.ownsVideo = false;
    this.faces = null;
    this.headPose = null;
    this.objects = null;
    this.frameSentAt = null;
    this.settleCrops(null);
    this.setStatus("stopped");
  }

  /**
   * Выровненное лицо 112×112 (RGBA) из следующего кадра — для локальной сверки личности.
   * null — в кадре нет единственного пригодного лица либо конвейер остановлен.
   */
  requestFaceCrop(): Promise<ArrayBuffer | null> {
    if (this.currentStatus !== "ready" || !this.worker) return Promise.resolve(null);
    return new Promise((resolve) => this.cropWaiters.push(resolve));
  }

  private settleCrops(crop: ArrayBuffer | null): void {
    const waiters = this.cropWaiters;
    this.cropWaiters = [];
    this.cropPending = false;
    // Фрагмент получает один ожидающий; остальным придёт следующий кадр или null.
    waiters.forEach((resolve, index) => resolve(index === 0 ? crop : null));
  }

  /** Метод, а не сравнение поля: TypeScript не сбрасывает сужение `this.currentStatus` после await. */
  private hasStatus(status: PipelineStatus): boolean {
    return this.currentStatus === status;
  }

  private setStatus(status: PipelineStatus, reason?: string): void {
    this.currentStatus = status;
    this.currentReason = reason;
    this.options.onStatus?.(status, reason);
  }

  private async prepareSource(): Promise<HTMLVideoElement> {
    const { source } = this.options;
    if (!("kind" in source)) return source;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([source]);
    this.ownsVideo = true;
    await video.play().catch(() => undefined);
    return video;
  }

  private readonly handleMessage = (event: MessageEvent<AiWorkerResponse>): void => {
    const message = event.data;
    switch (message.type) {
      case "ready": {
        this.clearInitTimer();
        const faceVersion = message.models?.face ?? message.modelVersion;
        this.faces =
          this.options.detectFaces === false
            ? null
            : new FaceTemporalDetector(this.options.emit, faceVersion, this.options.missingMs, this.options.multipleMs);
        this.headPose = this.options.detectHeadPose
          ? new HeadPoseTemporalDetector(this.options.emit, faceVersion, this.options.headPose)
          : null;
        this.objects =
          message.capabilities.objectDetection && message.models?.objects
            ? new ObjectTemporalDetector(
                this.options.emit,
                message.models.objects,
                this.options.objectConfirmationMs ?? DEFAULT_OBJECT_CONFIRMATION_MS,
                this.options.objectMinConfidence ?? DEFAULT_OBJECT_MIN_CONFIDENCE,
                undefined,
                this.options.phoneConfirmationMs,
              )
            : null;
        const episode = this.options.onEpisode;
        if (episode) {
          if (this.faces) this.faces.onActive = episode;
          if (this.objects) this.objects.onActive = episode;
        }
        this.readyInfo = {
          backend: message.backend,
          engine: message.engine ?? "shape-detection",
          models: message.models ?? { face: faceVersion, objects: null },
          capabilities: message.capabilities,
        };
        this.options.onReady?.(this.readyInfo);
        this.setStatus("ready");
        this.schedule(0);
        break;
      }
      case "observation":
        this.adapt();
        this.faces?.observe(message.faceCount, message.timestampMs, message.confidence, message.quality);
        this.headPose?.observe(
          {
            yaw: yawProxy(message.face),
            pitch: message.screenPose?.pitch ?? null,
            faceCount: message.faceCount,
            confidence: message.face?.score ?? message.confidence,
            quality: message.quality,
          },
          message.timestampMs,
        );
        // Кадр без прогона детектора предметов ничего не говорит о предметах:
        // временное подтверждение обновляется только по проверенным кадрам.
        if (message.objectsChecked) {
          this.objects?.observe(message.objects ?? [], message.timestampMs, message.quality);
        }
        if (message.faceCrop !== undefined) this.settleCrops(message.faceCrop);
        this.options.onObservation?.({
          faceCount: message.faceCount,
          face: message.face ?? null,
          screenPose: message.screenPose,
          mouthGap: message.mouthGap,
          confidence: message.confidence,
          quality: message.quality,
          objects: message.objects ?? [],
          objectsChecked: message.objectsChecked ?? false,
          timestampMs: message.timestampMs,
          modelVersion: message.modelVersion,
          models: message.models,
          inferenceMs: message.inferenceMs ?? 0,
        });
        break;
      case "unavailable":
        this.clearTimer();
        this.clearInitTimer();
        this.setStatus("unavailable", message.reason);
        break;
      case "error":
        // Кадр потерян — следующий уйдёт по расписанию.
        this.frameSentAt = null;
        if (this.cropPending) this.settleCrops(null);
        break;
    }
  };

  private readonly handleWorkerError = (event: ErrorEvent): void => {
    this.clearTimer();
    this.clearInitTimer();
    this.setStatus("unavailable", event.message || "AI worker crashed");
  };

  /**
   * Адаптивный FPS: если воркер обрабатывает кадр дольше 80 % интервала — замедляемся
   * (до minFps), если быстрее 40 % — ускоряемся (до maxFps).
   */
  private adapt(): void {
    if (this.frameSentAt === null) return;
    const latency = performance.now() - this.frameSentAt;
    this.frameSentAt = null;
    if (latency > this.intervalMs * 0.8) {
      this.intervalMs = clamp(this.intervalMs * 1.5, this.minIntervalMs, this.maxIntervalMs);
    } else if (latency < this.intervalMs * 0.4) {
      this.intervalMs = clamp(this.intervalMs / 1.25, this.minIntervalMs, this.maxIntervalMs);
    }
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.captureFrame();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearInitTimer(): void {
    if (this.initTimer !== null) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
  }

  private async captureFrame(): Promise<void> {
    if (this.currentStatus !== "ready" || !this.worker || !this.video) return;
    if (this.frameSentAt !== null && performance.now() - this.frameSentAt > FRAME_TIMEOUT_MS) {
      this.frameSentAt = null;
      this.intervalMs = clamp(this.intervalMs * 1.5, this.minIntervalMs, this.maxIntervalMs);
    }
    const busy = this.frameSentAt !== null;
    const ready = this.video.readyState >= 2 && this.video.videoWidth > 0;
    if (!busy && ready) {
      try {
        const bitmap = await createImageBitmap(this.video);
        if (this.currentStatus !== "ready" || !this.worker) {
          bitmap.close();
          return;
        }
        this.frameSentAt = performance.now();
        const crop = this.cropWaiters.length > 0;
        if (crop) this.cropPending = true;
        this.worker.postMessage({ type: "frame", bitmap, timestampMs: Date.now(), ...(crop ? { crop } : {}) } satisfies AiWorkerRequest, [bitmap]);
      } catch {
        this.frameSentAt = null;
      }
    }
    if (this.currentStatus === "ready") this.schedule(this.intervalMs);
  }
}
