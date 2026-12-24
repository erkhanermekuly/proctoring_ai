/**
 * Связывает микрофон, модель речи (`voice.worker.ts`) и движение губ из AI-воркера камеры в
 * событие «посторонний голос». Всё происходит на устройстве студента: звук существует только в
 * памяти порциями по 128 мс и затирается после расчёта.
 */
import type { ClientEvent } from "../events";
import framesUrl from "./frames.worklet.js?worker&url";
import { OutsiderVoiceDetector, type OutsiderVoiceOptions } from "./outsiderVoice";
import type { VoiceWorkerRequest, VoiceWorkerResponse } from "./voice.worker";
import { VOICE_BATCH_FRAMES, VOICE_FRAME, VOICE_SAMPLE_RATE } from "./voiceModel";

export interface VoiceMonitorHandle {
  /** Просвет губ в кадре, снятом в момент `at`; null — губы достоверно не видны. */
  observeMouth(gap: number | null, at: number): void;
  /** Забыть накопленное: попытка началась. */
  reset(): void;
  /** Возобновить AudioContext после жеста пользователя (autoplay policy). */
  resume(): Promise<void>;
  stop(): void;
}

/** Порции звука 16 кГц из микрофона. */
export interface FrameSource {
  resume(): Promise<void>;
  stop(): void;
}

export interface VoiceMonitorOptions {
  emit: (event: ClientEvent) => void;
  onActive?: (at: number) => void;
  onChange?: (active: boolean) => void;
  detector?: OutsiderVoiceOptions;
  /** Инъекции для тестов. */
  createWorker?: () => Worker;
  openFrames?: (stream: MediaStream, onFrames: (samples: Float32Array) => void) => Promise<FrameSource>;
  now?: () => number;
}

function createVoiceWorker(): Worker {
  return new Worker(new URL("./voice.worker.ts", import.meta.url), { type: "module", name: "voice-worker" });
}

/**
 * Контекст на 16 кГц, а где браузер не подключает к нему микрофон (Firefox) — на частоте
 * устройства: до 16 кГц отсчёты доводит модуль захвата.
 */
async function openMicrophoneFrames(stream: MediaStream, onFrames: (samples: Float32Array) => void): Promise<FrameSource> {
  let failure: unknown = new Error("AUDIO_UNAVAILABLE");
  for (const options of [{ sampleRate: VOICE_SAMPLE_RATE }, {}] as AudioContextOptions[]) {
    let context: AudioContext | undefined;
    try {
      context = new AudioContext(options);
      const opened = context;
      const source = opened.createMediaStreamSource(stream);
      await opened.audioWorklet.addModule(framesUrl);
      const node = new AudioWorkletNode(opened, "voice-frames", {
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { size: VOICE_FRAME * VOICE_BATCH_FRAMES, rate: VOICE_SAMPLE_RATE },
      });
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => onFrames(data);
      source.connect(node);
      // Узел обрабатывается, только пока связан с выходом; сам он на выход ничего не подаёт.
      node.connect(opened.destination);
      return {
        async resume() {
          if (opened.state === "suspended") await opened.resume().catch(() => undefined);
        },
        stop() {
          node.port.onmessage = null;
          node.port.postMessage("stop");
          source.disconnect();
          node.disconnect();
          void opened.close().catch(() => undefined);
        },
      };
    } catch (error) {
      failure = error;
      void context?.close().catch(() => undefined);
    }
  }
  throw failure;
}

/** Без воркера, Web Audio или модели монитор молчит: экзамен и остальные проверки идут дальше. */
export function startVoiceMonitor(stream: MediaStream, options: VoiceMonitorOptions): VoiceMonitorHandle {
  const now = options.now ?? (() => Date.now());
  const detector = new OutsiderVoiceDetector(options.emit, options.detector);
  detector.onActive = options.onActive ?? null;
  detector.onChange = options.onChange ?? null;
  let stopped = false;
  let source: FrameSource | null = null;
  let worker: Worker | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    source?.stop();
    source = null;
    worker?.terminate();
    worker = null;
    detector.reset();
  };

  const onFrames = (samples: Float32Array) => {
    const [track] = stream.getAudioTracks();
    if (stopped || !worker || !track || track.readyState !== "live" || track.muted) return;
    worker.postMessage({ type: "audio", samples, endedAt: now() } satisfies VoiceWorkerRequest, [samples.buffer]);
  };

  const onMessage = ({ data }: MessageEvent<VoiceWorkerResponse>) => {
    if (stopped) return;
    if (data.type === "speech") {
      detector.observeSpeech(data.probabilities, data.endedAt);
    } else if (data.type === "unavailable") {
      stop();
    } else {
      // Микрофон подключается к анализу, только когда модель готова.
      (options.openFrames ?? openMicrophoneFrames)(stream, onFrames)
        .then((opened) => {
          if (stopped) return opened.stop();
          source = opened;
          // Модель могла загрузиться уже после жеста «начать экзамен»: ждать следующего нельзя.
          void opened.resume();
        })
        .catch(stop);
    }
  };

  try {
    worker = (options.createWorker ?? createVoiceWorker)();
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", stop);
    worker.postMessage({ type: "init" } satisfies VoiceWorkerRequest);
  } catch {
    stop();
  }

  return {
    observeMouth(gap, at) {
      if (!stopped) detector.observeMouth(gap, at);
    },
    reset: () => detector.reset(),
    async resume() {
      await source?.resume();
    },
    stop,
  };
}
