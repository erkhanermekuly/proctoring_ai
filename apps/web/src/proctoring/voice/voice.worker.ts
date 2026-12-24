/// <reference lib="webworker" />
/**
 * Воркер распознавания речи: получает короткие порции звука микрофона, возвращает только
 * вероятности речи. Отсчёты затираются сразу после расчёта; сеть — лишь для загрузки модели
 * и WASM-рантайма с origin приложения.
 */
import { ORT_WASM_PATH } from "../identity/identityModel";
import { VoiceEngine } from "./voiceEngine";
import { VOICE_MODEL } from "./voiceModel";

export type VoiceWorkerRequest = { type: "init" } | { type: "audio"; samples: Float32Array; endedAt: number };
export type VoiceWorkerResponse =
  | { type: "ready" }
  | { type: "unavailable"; reason: string }
  | { type: "speech"; probabilities: number[]; endedAt: number };

const scope = self as unknown as DedicatedWorkerGlobalScope;
/** Очередь на медленном устройстве не растёт: лишние порции пропускаются. */
const MAX_PENDING = 8;
let engine: VoiceEngine | null = null;
let queue: Promise<void> = Promise.resolve();
let pending = 0;

function respond(message: VoiceWorkerResponse): void {
  scope.postMessage(message);
}

async function start(): Promise<void> {
  try {
    const response = await fetch(new URL(VOICE_MODEL.path, scope.location.origin), {
      mode: "same-origin", redirect: "error", credentials: "omit",
    });
    if (!response.ok) throw new Error("MODEL_FETCH_FAILED");
    engine = await VoiceEngine.create(await response.arrayBuffer(), new URL(ORT_WASM_PATH, scope.location.origin).href);
    respond({ type: "ready" });
  } catch (error) {
    respond({ type: "unavailable", reason: error instanceof Error ? error.message : "MODEL_LOAD_FAILED" });
  }
}

scope.addEventListener("message", ({ data }: MessageEvent<VoiceWorkerRequest>) => {
  if (data.type === "init") {
    void start();
    return;
  }
  if (!engine || pending >= MAX_PENDING) {
    data.samples.fill(0);
    return;
  }
  const current = engine;
  pending += 1;
  queue = queue
    .then(async () => respond({ type: "speech", probabilities: await current.probabilities(data.samples), endedAt: data.endedAt }))
    .catch(() => {
      engine = null;
      respond({ type: "unavailable", reason: "MODEL_RUN_FAILED" });
    })
    .finally(() => {
      pending -= 1;
    });
});
