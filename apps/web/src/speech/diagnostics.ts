import { SAMPLE_RATE, SpeechError, wipe, type SpeechLanguage, type SpeechResult } from "./speechModel";

/**
 * Диагностика устного ответа перед первым использованием (план P0-08): память устройства,
 * доступность и целостность модели, микрофон и время распознавания. Проверка идёт на
 * устройстве; пробная запись не сохраняется и не отправляется. При любом отказе голосовой
 * ввод закрыт, студенту предлагается текст.
 */
export const SPEECH_LIMITS = {
  /** `navigator.deviceMemory` ниже этого значения — модель может не поместиться в память. */
  minDeviceMemoryGb: 2,
  /** Распознавание дольше этого не укладывается в ожидание ответа (55 с в интерфейсе). */
  maxRecognitionMs: 40_000,
  /** Длина синтетической пробы. Whisper дополняет запись до 30 с, время от длины почти не зависит. */
  probeSeconds: 5,
  /** Длина пробной записи с микрофона. */
  microphoneSeconds: 1.5,
  /** Пик ниже этого значения (из 32767) — цифровая тишина: микрофон выключен или заглушён. */
  silencePeak: 4,
  /** Предел всей пробы вместе с первой загрузкой модели (32 МБ). */
  probeTimeoutMs: 180_000,
} as const;

export type MemoryStatus = "OK" | "LOW" | "UNKNOWN";
export type ModelStatus = "OK" | "UNAVAILABLE" | "INTEGRITY" | "RUNTIME";
export type MicrophoneStatus = "OK" | "DENIED" | "UNAVAILABLE" | "SILENT";
export type RecognitionStatus = "OK" | "SLOW" | "FAILED" | "SKIPPED";

export type SpeechProblem =
  | "LOW_MEMORY"
  | "MODEL_UNAVAILABLE"
  | "MODEL_INTEGRITY"
  | "RUNTIME_UNAVAILABLE"
  | "RECOGNITION_FAILED"
  | "RECOGNITION_SLOW"
  | "MICROPHONE_DENIED"
  | "MICROPHONE_UNAVAILABLE"
  | "MICROPHONE_SILENT";

export interface SpeechCheck {
  memory: MemoryStatus;
  model: ModelStatus;
  microphone: MicrophoneStatus;
  recognition: RecognitionStatus;
  /** Время распознавания пробы, мс; `null`, если распознавание не выполнялось. */
  recognitionMs: number | null;
  verdict: "READY" | "TEXT_ONLY";
  problems: SpeechProblem[];
}

export interface DiagnosticsDeps {
  /** `navigator.deviceMemory`, если браузер его сообщает. */
  deviceMemoryGb?: number;
  recognize(pcm: ArrayBuffer, language: SpeechLanguage, signal: AbortSignal): Promise<SpeechResult>;
  /** Короткая запись с микрофона: моно PCM 16 кГц, 16 бит. */
  recordProbe(seconds: number, signal: AbortSignal): Promise<ArrayBuffer>;
}

export function memoryStatus(deviceMemoryGb: number | undefined): MemoryStatus {
  if (typeof deviceMemoryGb !== "number" || !Number.isFinite(deviceMemoryGb)) return "UNKNOWN";
  return deviceMemoryGb < SPEECH_LIMITS.minDeviceMemoryGb ? "LOW" : "OK";
}

/** Синтетическая проба: тихий детерминированный шум. Речи и данных студента в ней нет. */
export function probeSample(seconds: number = SPEECH_LIMITS.probeSeconds): ArrayBuffer {
  const samples = new Int16Array(Math.round(seconds * SAMPLE_RATE));
  let state = 0x2545f491;
  for (let index = 0; index < samples.length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    samples[index] = (state >> 22) & 0xff;
  }
  return samples.buffer;
}

export function microphoneStatus(pcm: ArrayBuffer): MicrophoneStatus {
  const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
  if (!samples.length) return "UNAVAILABLE";
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  return peak < SPEECH_LIMITS.silencePeak ? "SILENT" : "OK";
}

function microphoneFailure(error: unknown): MicrophoneStatus {
  const name = error instanceof Error ? error.name : "";
  return name === "NotAllowedError" || name === "SecurityError" ? "DENIED" : "UNAVAILABLE";
}

/** Итог: голос разрешён только когда каждая проверка пройдена. */
export function assess(
  parts: Pick<SpeechCheck, "memory" | "model" | "microphone" | "recognition" | "recognitionMs">,
): SpeechCheck {
  const problems: SpeechProblem[] = [];
  if (parts.memory === "LOW") problems.push("LOW_MEMORY");
  if (parts.model === "UNAVAILABLE") problems.push("MODEL_UNAVAILABLE");
  if (parts.model === "INTEGRITY") problems.push("MODEL_INTEGRITY");
  if (parts.model === "RUNTIME") problems.push("RUNTIME_UNAVAILABLE");
  if (parts.recognition === "FAILED") problems.push("RECOGNITION_FAILED");
  if (parts.recognition === "SLOW") problems.push("RECOGNITION_SLOW");
  if (parts.microphone === "DENIED") problems.push("MICROPHONE_DENIED");
  if (parts.microphone === "UNAVAILABLE") problems.push("MICROPHONE_UNAVAILABLE");
  if (parts.microphone === "SILENT") problems.push("MICROPHONE_SILENT");
  const ready = !problems.length && parts.model === "OK" && parts.recognition === "OK" && parts.microphone === "OK";
  return { ...parts, verdict: ready ? "READY" : "TEXT_ONLY", problems };
}

/**
 * Порядок: память → модель и время распознавания на синтетической пробе → микрофон.
 * Отмена (`signal`) прерывает проверку исключением; отказ любой части — это результат, а не
 * исключение.
 */
export async function runSpeechDiagnostics(
  deps: DiagnosticsDeps,
  language: SpeechLanguage,
  signal: AbortSignal,
): Promise<SpeechCheck> {
  signal.throwIfAborted();
  const memory = memoryStatus(deps.deviceMemoryGb);
  let model: ModelStatus = "OK";
  let recognition: RecognitionStatus = "SKIPPED";
  let recognitionMs: number | null = null;
  const probe = new AbortController();
  const forward = () => probe.abort(signal.reason);
  signal.addEventListener("abort", forward, { once: true });
  const timer = setTimeout(() => probe.abort(new Error("PROBE_TIMEOUT")), SPEECH_LIMITS.probeTimeoutMs);
  try {
    const { timings } = await deps.recognize(probeSample(), language, probe.signal);
    recognitionMs = timings.recognizeMs;
    recognition = recognitionMs > SPEECH_LIMITS.maxRecognitionMs ? "SLOW" : "OK";
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof SpeechError ? error.code : "RECOGNITION_FAILED";
    if (probe.signal.aborted) recognition = "SLOW";
    else if (code === "MODEL_UNAVAILABLE") model = "UNAVAILABLE";
    else if (code === "MODEL_INTEGRITY") model = "INTEGRITY";
    else if (code === "RUNTIME_UNAVAILABLE") model = "RUNTIME";
    else recognition = "FAILED";
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forward);
  }
  let microphone: MicrophoneStatus;
  let recording: ArrayBuffer | undefined;
  try {
    signal.throwIfAborted();
    recording = await deps.recordProbe(SPEECH_LIMITS.microphoneSeconds, signal);
    microphone = microphoneStatus(recording);
  } catch (error) {
    signal.throwIfAborted();
    microphone = microphoneFailure(error);
  } finally {
    wipe(recording);
  }
  return assess({ memory, model, microphone, recognition, recognitionMs });
}

const READY_KEY = "speech-check:";

/** Запоминается только факт успешной проверки этой версии модели — до закрытия вкладки. */
export function rememberReady(storage: Pick<Storage, "setItem"> | undefined, modelSha: string): void {
  try {
    storage?.setItem(READY_KEY + modelSha, "READY");
  } catch {
    // Хранилище недоступно — проверка повторится.
  }
}

export function wasReady(storage: Pick<Storage, "getItem"> | undefined, modelSha: string): boolean {
  try {
    return storage?.getItem(READY_KEY + modelSha) === "READY";
  } catch {
    return false;
  }
}
