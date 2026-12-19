import { SpeechError, type SpeechFailure, type SpeechLanguage, type SpeechResult } from "./speechModel";

const FAILURES: readonly SpeechFailure[] = [
  "MODEL_UNAVAILABLE",
  "MODEL_INTEGRITY",
  "RUNTIME_UNAVAILABLE",
  "RECOGNITION_FAILED",
];

/**
 * Распознать запись в отдельном воркере на устройстве. Буфер передаётся воркеру во владение и
 * обнуляется им после работы. Серверного распознавания нет: при отказе вызывающий код
 * предлагает ввод текста (план P0-09), запись никуда не отправляется.
 */
export function recognizeLocal(pcm: ArrayBuffer, language: SpeechLanguage, signal: AbortSignal): Promise<SpeechResult> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./speech.worker.ts", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.terminate();
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      cleanup();
      if (data && typeof data.text === "string" && data.timings) {
        resolve({ text: data.text, timings: data.timings });
      } else {
        reject(new SpeechError(FAILURES.includes(data?.error) ? data.error : "RECOGNITION_FAILED"));
      }
    };
    worker.onerror = () => {
      cleanup();
      reject(new SpeechError("RUNTIME_UNAVAILABLE"));
    };
    worker.postMessage({ pcm, language }, [pcm]);
  });
}
