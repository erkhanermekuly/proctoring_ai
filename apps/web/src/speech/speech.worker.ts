import { configureWasm, initWhisper, loadWasmModule } from "@fugood/node-whisper-wasm";

import {
  SPEECH_CACHE,
  SPEECH_CACHE_PREFIX,
  SPEECH_MODEL,
  SPEECH_MODEL_PATH,
  SpeechError,
  verifiedModel,
  wipe,
  type SpeechFailure,
  type SpeechLanguage,
} from "./speechModel";

/**
 * Распознавание речи в памяти устройства (план P0-07). Воркер получает моно PCM 16 кГц,
 * загружает модель с origin приложения, проверяет её SHA-256 и кеширует только модель.
 * Сеть используется для одного запроса — GET файла модели; звук и текст никуда не уходят.
 */
type Runtime = { FS: { writeFile(path: string, bytes: Uint8Array): void; unlink(path: string): void } };
interface Request {
  pcm: ArrayBuffer;
  language: SpeechLanguage;
}

async function modelBytes(): Promise<Uint8Array> {
  const path = new URL(SPEECH_MODEL_PATH, self.location.origin);
  const cache = typeof caches === "undefined" ? null : await caches.open(SPEECH_CACHE).catch(() => null);
  const cached = (await cache?.match(path)) ?? null;
  let response = cached;
  if (!response) {
    try {
      response = await fetch(path, { mode: "same-origin", redirect: "error", credentials: "omit" });
    } catch {
      throw new SpeechError("MODEL_UNAVAILABLE");
    }
  }
  if (!response.ok) throw new SpeechError("MODEL_UNAVAILABLE");
  const bytes = await response.arrayBuffer();
  let model: Uint8Array;
  try {
    model = await verifiedModel(bytes);
  } catch (error) {
    await cache?.delete(path);
    throw error;
  }
  if (cache && !cached) await cache.put(path, new Response(bytes)).catch(() => undefined);
  // Прежние версии модели в кеше не нужны.
  if (typeof caches !== "undefined") {
    for (const name of await caches.keys().catch(() => [])) {
      if (name.startsWith(SPEECH_CACHE_PREFIX) && name !== SPEECH_CACHE) await caches.delete(name);
    }
  }
  return model;
}

async function recognize({ pcm, language }: Request) {
  const started = performance.now();
  let runtime: Runtime;
  try {
    configureWasm({ worker: false, threads: false });
    runtime = (await loadWasmModule()) as Runtime;
  } catch {
    throw new SpeechError("RUNTIME_UNAVAILABLE");
  }
  const bytes = await modelBytes();
  const filePath = "/" + SPEECH_MODEL.file;
  let context: Awaited<ReturnType<typeof initWhisper>>;
  try {
    runtime.FS.writeFile(filePath, bytes);
    context = await initWhisper({ filePath, useGpu: false, worker: false, cacheModel: false });
    runtime.FS.unlink(filePath);
  } catch {
    // Чаще всего — нехватка памяти для модели.
    throw new SpeechError("RUNTIME_UNAVAILABLE");
  }
  const loaded = performance.now();
  try {
    const result = await context.transcribeData(pcm, { language }).promise;
    return {
      text: result.result.trim(),
      timings: { loadMs: Math.round(loaded - started), recognizeMs: Math.round(performance.now() - loaded) },
    };
  } catch {
    throw new SpeechError("RECOGNITION_FAILED");
  } finally {
    await context.release().catch(() => undefined);
  }
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    self.postMessage(await recognize(data));
  } catch (error) {
    const code: SpeechFailure = error instanceof SpeechError ? error.code : "RECOGNITION_FAILED";
    self.postMessage({ error: code });
  } finally {
    wipe(data.pcm);
  }
};
