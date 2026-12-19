import captureUrl from "./capture.worklet.js?worker&url";
import { SAMPLE_RATE, recordingSeconds, within } from "./speechModel";

/** Запуск аудиоконтекста и модуля захвата: без аудиоподсистемы браузер может не ответить вовсе. */
const START_TIMEOUT_MS = 10_000;

export interface Capture {
  /** Моно PCM 16 кГц, 16 бит. Владелец буфера — вызывающий код. */
  complete: Promise<ArrayBuffer>;
  stop: () => void;
}

/**
 * Контекст на 16 кГц, а где браузер не подключает к нему микрофон (Firefox) — на родной
 * частоте устройства: тогда до 16 кГц отсчёты доводит сам модуль захвата.
 */
function openContext(stream: MediaStream): { context: AudioContext; source: MediaStreamAudioSourceNode } {
  let failure: unknown;
  for (const options of [{ sampleRate: SAMPLE_RATE }, {}] as AudioContextOptions[]) {
    let context: AudioContext | undefined;
    try {
      context = new AudioContext(options);
      return { context, source: context.createMediaStreamSource(stream) };
    } catch (error) {
      failure = error;
      if (context) void context.close().catch(() => undefined);
    }
  }
  throw failure;
}

/**
 * Запись с микрофона через AudioWorklet: моно, 16 кГц, не длиннее `seconds`. Отсчёты копятся
 * в памяти вкладки; MediaRecorder и файлы не используются. Поток, узел и контекст
 * освобождаются при завершении, отмене и ошибке.
 */
export async function capturePcm(seconds: number, signal: AbortSignal): Promise<Capture> {
  if (!(seconds > 0) || seconds > 30) throw new Error("RECORDING_LIMIT");
  signal.throwIfAborted();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let timer: number | undefined;
  const release = () => {
    clearTimeout(timer);
    worklet?.disconnect();
    worklet?.port.close();
    stream.getTracks().forEach((track) => track.stop());
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  };
  try {
    signal.throwIfAborted();
    const opened = openContext(stream);
    context = opened.context;
    await within(
      Promise.all([context.audioWorklet.addModule(captureUrl), context.resume()]),
      START_TIMEOUT_MS,
      "CAPTURE_UNAVAILABLE",
    );
    signal.throwIfAborted();
    worklet = new AudioWorkletNode(context, "bounded-mono-capture", {
      channelCount: 1,
      channelCountMode: "explicit",
      processorOptions: { limit: Math.round(seconds * SAMPLE_RATE), rate: SAMPLE_RATE },
    });
    const node = worklet;
    const stop = () => node.port.postMessage("finish");
    let cleanup: () => void;
    const complete = new Promise<ArrayBuffer>((resolve, reject) => {
      const cancel = () => reject(new Error("CAPTURE_CANCELLED"));
      const done = () => {
        signal.removeEventListener("abort", cancel);
        stream.getAudioTracks()[0]?.removeEventListener("ended", cancel);
        release();
      };
      signal.addEventListener("abort", cancel, { once: true });
      stream.getAudioTracks()[0]?.addEventListener("ended", cancel, { once: true });
      node.onprocessorerror = cancel;
      node.port.onmessage = ({ data }) => resolve(data);
      cleanup = done;
    }).finally(() => cleanup());
    opened.source.connect(node);
    node.connect(context.destination);
    timer = window.setTimeout(stop, seconds * 1000);
    return { complete, stop };
  } catch (error) {
    release();
    throw error;
  }
}

/** Запись ответа: длительность — настройка попытки, 5–30 секунд (план P0-07). */
export function captureSpeech(seconds: number, signal: AbortSignal): Promise<Capture> {
  return capturePcm(recordingSeconds(seconds), signal);
}
