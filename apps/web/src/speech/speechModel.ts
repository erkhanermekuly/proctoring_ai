/**
 * Модель распознавания речи на устройстве (план P0-07). Файл отдаётся с origin приложения
 * (`/models/speech/`), воркер проверяет SHA-256 до запуска и кеширует только модель.
 * Версия и контрольная сумма продублированы в `public/models/speech/MODEL.md`;
 * `speech.test.ts` сверяет их с файлом.
 */
export const SPEECH_MODEL = {
  file: "ggml-tiny-q5_1.bin",
  version: "whisper-tiny-q5_1@81871056",
  sha256: "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7",
  bytes: 32152673,
} as const;

export const SPEECH_MODEL_PATH = `/models/speech/${SPEECH_MODEL.file}`;
/** Кеш содержит только файл модели; имя привязано к контрольной сумме. */
export const SPEECH_CACHE_PREFIX = "local-speech-";
export const SPEECH_CACHE = SPEECH_CACHE_PREFIX + SPEECH_MODEL.sha256;

export const SAMPLE_RATE = 16000;
export const MIN_RECORDING_SECONDS = 5;
export const MAX_RECORDING_SECONDS = 30;

export type SpeechLanguage = "ru" | "kk";

/** Коды отказа воркера. Текст и звук в сообщение об ошибке не попадают. */
export type SpeechFailure =
  | "MODEL_UNAVAILABLE"
  | "MODEL_INTEGRITY"
  | "RUNTIME_UNAVAILABLE"
  | "RECOGNITION_FAILED";

export class SpeechError extends Error {
  constructor(readonly code: SpeechFailure) {
    super(code);
    this.name = "SpeechError";
  }
}

export interface SpeechTimings {
  /** Загрузка и проверка модели, запуск среды выполнения. */
  loadMs: number;
  /** Само распознавание. */
  recognizeMs: number;
}

export interface SpeechResult {
  text: string;
  timings: SpeechTimings;
}

/** Длительность записи задаётся настройкой попытки и не выходит за 5–30 секунд. */
export function recordingSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new Error("RECORDING_LIMIT");
  if (value < MIN_RECORDING_SECONDS || value > MAX_RECORDING_SECONDS) throw new Error("RECORDING_LIMIT");
  return value;
}

export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** Модель с другой суммой не запускается. */
export async function verifiedModel(bytes: ArrayBuffer, expected: string = SPEECH_MODEL.sha256): Promise<Uint8Array> {
  if ((await sha256Hex(bytes)) !== expected) throw new SpeechError("MODEL_INTEGRITY");
  return new Uint8Array(bytes);
}

/** Заголовок WAV для прослушивания записи на устройстве; в сеть файл не уходит. */
export function wave(pcm: ArrayBuffer): Blob {
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const label = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
  };
  label(0, "RIFF");
  view.setUint32(4, pcm.byteLength + 36, true);
  label(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  label(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm], { type: "audio/wav" });
}

/** Обнулить отсчёты: буфер с речью не остаётся в памяти дольше, чем нужен. */
export function wipe(pcm: ArrayBuffer | null | undefined): void {
  if (pcm && pcm.byteLength) new Uint8Array(pcm).fill(0);
}

/** Ограничить ожидание: зависшая операция превращается в отказ с кодом, а не в вечное ожидание. */
export function within<T>(promise: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
