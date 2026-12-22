/// <reference lib="webworker" />
/**
 * Воркер локальной сверки личности. Модель загружается с origin приложения и проверяется по
 * SHA-256; выровненные фрагменты лица приходят из AI-воркера через основной поток и после
 * вычисления затираются. Сеть используется только для загрузки модели и WASM-рантайма.
 */
import { IdentityEngine, IdentityModelError } from "./engine";
import { IDENTITY_MODEL, ORT_WASM_PATH } from "./identityModel";
import type { IdentityRequest, IdentityResponse } from "./protocol";
import { IdentityService } from "./service";

const scope = self as unknown as DedicatedWorkerGlobalScope;
let engine: IdentityEngine | null = null;
let service: IdentityService | null = null;
let starting: Promise<void> | null = null;

function respond(message: IdentityResponse): void {
  scope.postMessage(message);
}

async function modelBytes(): Promise<ArrayBuffer> {
  const url = new URL(IDENTITY_MODEL.path, scope.location.origin);
  let response: Response;
  try {
    response = await fetch(url, { mode: "same-origin", redirect: "error", credentials: "omit" });
  } catch {
    throw new IdentityModelError("MODEL_FETCH_FAILED");
  }
  if (!response.ok) throw new IdentityModelError("MODEL_FETCH_FAILED");
  return response.arrayBuffer();
}

async function start(): Promise<void> {
  try {
    engine = await IdentityEngine.create(await modelBytes(), new URL(ORT_WASM_PATH, scope.location.origin).href);
    service = new IdentityService(engine);
    respond({ type: "ready", modelVersion: IDENTITY_MODEL.version });
  } catch (error) {
    respond({ type: "unavailable", reason: error instanceof IdentityModelError ? error.reason : "MODEL_LOAD_FAILED" });
  }
}

scope.addEventListener("message", (event: MessageEvent<IdentityRequest>) => {
  const message = event.data;
  void (async () => {
    if (message.type === "init") {
      starting ??= start();
      return;
    }
    if (starting) await starting;
    if (message.type === "release") {
      service?.forget();
      return;
    }
    if (message.type === "enroll") {
      const result = service
        ? await service.enroll(message.owner, message.crops, message.ttlMs)
        : ({ ok: false, reason: "UNAVAILABLE" } as const);
      respond({ type: "enrolled", id: message.id, result });
      return;
    }
    if (message.type === "remember") {
      const result = service ? await service.remember(message.owner, message.crops) : ({ ok: false, reason: "UNAVAILABLE" } as const);
      respond({ type: "remembered", id: message.id, result });
      return;
    }
    const result = service
      ? await service.verify(message.owner, message.crop, { baseline: message.baseline, memoryOnly: message.memoryOnly })
      : ({ decision: "UNAVAILABLE", reason: "ENGINE" } as const);
    respond({ type: "verified", id: message.id, result });
  })();
});
