/**
 * Adapter over the client-side AI runtime (`src/proctoring/aiRuntime.ts`). The UI never
 * blocks on AI: when the runtime fails to start, the status is reported honestly as
 * "unavailable", together with the engine/model details when it is running. Detectors are
 * enabled per the session policy snapshot (`proctoring.detectors`).
 */
import { ClientAiPipeline, type PipelineReadyInfo, type PipelineStatus, type WorkerObservation } from "../proctoring/aiRuntime";
import type { ClientEvent, ProctoringEventType } from "../proctoring/events";

/**
 * `disabled` — AI выключен политикой (режим MANUAL или все AI-детекторы отключены);
 * `not_required` — экзамен не использует камеру, анализировать нечего (это не сбой браузера).
 */
export type AiStatus = "starting" | "active" | "unavailable" | "stopped" | "disabled" | "not_required";

export interface AiInfo {
  engine: PipelineReadyInfo["engine"];
  faceModel: string;
  objectModel: string | null;
  objectDetection: boolean;
}

export interface AiDetectors {
  face: boolean;
  objects: boolean;
  headPose: boolean;
  /** Просвет губ для события «посторонний голос». */
  lips?: boolean;
}

export interface AiPipelineOptions {
  stream: MediaStream;
  detectors?: AiDetectors;
  objectMinConfidence?: number;
  onEvent: (event: ClientEvent) => void;
  /** Отправленный эпизод (несколько лиц, предмет) всё ещё виден в кадре в момент `at`. */
  onEpisode?: (type: ProctoringEventType, at: number) => void;
  onStatus: (status: AiStatus, reason?: string) => void;
  onInfo?: (info: AiInfo) => void;
  onObservation?: (observation: WorkerObservation) => void;
}

export interface AiPipelineHandle {
  stop(): void;
  /** Текущая частота кадров инференса (адаптивная, 2–10). */
  fps(): number | null;
  /** Выровненное лицо следующего кадра для локальной сверки личности; null — лицо непригодно. */
  faceCrop(): Promise<ArrayBuffer | null>;
  /** Нажатие клавиши (только время): наклон головы к клавиатуре не считается отклонением. */
  noteTyping(timestampMs: number): void;
}

function normalizeStatus(status: PipelineStatus): AiStatus {
  switch (status) {
    case "ready":
      return "active";
    case "starting":
      return "starting";
    case "stopped":
      return "stopped";
    default:
      return "unavailable";
  }
}

export function startAiPipeline(options: AiPipelineOptions): AiPipelineHandle {
  const [track] = options.stream.getVideoTracks();
  if (!track || typeof Worker === "undefined") {
    options.onStatus("unavailable", "NO_VIDEO_TRACK");
    return { stop: () => undefined, fps: () => null, faceCrop: async () => null, noteTyping: () => undefined };
  }
  const detectors = options.detectors ?? { face: true, objects: true, headPose: true };

  let stopped = false;
  const pipeline = new ClientAiPipeline({
    source: track,
    detectObjects: detectors.objects,
    objectMinConfidence: options.objectMinConfidence,
    phoneConfirmationMs: 0,
    detectFaces: detectors.face,
    detectHeadPose: detectors.headPose,
    trackLips: detectors.lips,
    emit: (event) => {
      if (!stopped) options.onEvent(event);
    },
    onEpisode: (type, at) => {
      if (!stopped) options.onEpisode?.(type, at);
    },
    onStatus: (status, reason) => {
      if (!stopped) options.onStatus(normalizeStatus(status), reason);
    },
    onObservation: (observation) => {
      if (!stopped) options.onObservation?.(observation);
    },
    onReady: (info) => {
      if (stopped) return;
      options.onInfo?.({
        engine: info.engine,
        faceModel: info.models.face,
        objectModel: info.models.objects,
        objectDetection: info.capabilities.objectDetection,
      });
    },
  });
  pipeline.start().catch(() => {
    if (!stopped) options.onStatus("unavailable", "START_FAILED");
  });

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        pipeline.stop();
      } catch {
        /* the worker may already be gone */
      }
      options.onStatus("stopped");
    },
    fps() {
      return stopped || pipeline.status !== "ready" ? null : Math.round(pipeline.fps * 10) / 10;
    },
    faceCrop() {
      return stopped ? Promise.resolve(null) : pipeline.requestFaceCrop();
    },
    noteTyping(timestampMs) {
      if (!stopped) pipeline.noteTyping(timestampMs);
    },
  };
}
