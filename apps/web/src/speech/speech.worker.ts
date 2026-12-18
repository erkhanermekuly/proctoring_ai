import { configureWasm, initWhisper, loadWasmModule } from "@fugood/node-whisper-wasm";

const filename = "ggml-tiny-q5_1.bin";
const hash = "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7";
type Runtime = { FS: { writeFile(path: string, bytes: Uint8Array): void; unlink(path: string): void } };

async function modelBytes(): Promise<Uint8Array> {
  const path = new URL("/models/speech/" + filename, self.location.origin);
  const cache = await caches.open("local-speech-" + hash);
  const cached = await cache.match(path);
  const response = cached ?? await fetch(path, { mode: "same-origin", redirect: "error", credentials: "omit" });
  if (!response.ok) throw new Error("MODEL_UNAVAILABLE");
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if (Array.from(digest, n => n.toString(16).padStart(2, "0")).join("") !== hash) {
    await cache.delete(path);
    throw new Error("MODEL_INTEGRITY");
  }
  if (!cached) await cache.put(path, new Response(bytes));
  return new Uint8Array(bytes);
}

self.onmessage = async ({data}: MessageEvent<{pcm: ArrayBuffer; language: "ru" | "kk"}>) => {
  try {
    configureWasm({worker: false, threads: false});
    const [runtime, bytes] = await Promise.all([loadWasmModule() as Promise<Runtime>, modelBytes()]);
    const filePath = "/" + filename;
    runtime.FS.writeFile(filePath, bytes);
    const context = await initWhisper({filePath, useGpu: false, worker: false, cacheModel: false});
    runtime.FS.unlink(filePath);
    const result = await context.transcribeData(data.pcm, {language: data.language}).promise;
    await context.release();
    self.postMessage({text: result.result.trim()});
  } catch {
    self.postMessage({error: "LOCAL_SPEECH_UNAVAILABLE"});
  } finally {
    new Uint8Array(data.pcm).fill(0);
  }
};
