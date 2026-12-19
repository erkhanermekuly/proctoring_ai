/**
 * Выполнение SFace через onnxruntime-web (WASM, один поток — без SharedArrayBuffer и без
 * требований cross-origin isolation). Используется воркером `identity.worker.ts`.
 */
import * as ort from "onnxruntime-web/wasm";

import { normalize, tensorData } from "./embedding";
import { CROP_SIZE, EMBEDDING_SIZE, IDENTITY_MODEL } from "./identityModel";

export class IdentityModelError extends Error {
  constructor(readonly reason: "MODEL_FETCH_FAILED" | "MODEL_HASH_MISMATCH" | "MODEL_LOAD_FAILED" | "MODEL_OUTPUT_INVALID") {
    super(`Identity model is unavailable: ${reason}`);
    this.name = "IdentityModelError";
  }
}

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class IdentityEngine {
  private constructor(private session: ort.InferenceSession | null) {}

  /** Загружает модель из проверенных байтов; несовпадение SHA-256 — модель не используется. */
  static async create(model: ArrayBuffer | Uint8Array, wasmUrl?: string): Promise<IdentityEngine> {
    if ((await sha256Hex(model)) !== IDENTITY_MODEL.sha256) throw new IdentityModelError("MODEL_HASH_MISMATCH");
    ort.env.logLevel = "error";
    ort.env.wasm.numThreads = 1;
    // Задан только адрес .wasm: JS-загрузчик берётся из самого бандла. Отдельный .mjs не нужен —
    // веб-сервер с `X-Content-Type-Options: nosniff` отдал бы его не как скрипт.
    if (wasmUrl) ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    try {
      const bytes = model instanceof Uint8Array ? model : new Uint8Array(model);
      // logSeverityLevel 3: только ошибки (модель OpenCV Zoo даёт сотни предупреждений графа).
      const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], logSeverityLevel: 3 });
      return new IdentityEngine(session);
    } catch {
      throw new IdentityModelError("MODEL_LOAD_FAILED");
    }
  }

  /** Нормированные признаки выровненного лица 112×112 (RGBA). */
  async embed(rgba: Uint8ClampedArray | Uint8Array): Promise<Float32Array> {
    const session = this.session;
    if (!session) throw new IdentityModelError("MODEL_LOAD_FAILED");
    const input = tensorData(rgba);
    try {
      const tensor = new ort.Tensor("float32", input, [1, 3, CROP_SIZE, CROP_SIZE]);
      const output = (await session.run({ [session.inputNames[0]]: tensor }))[session.outputNames[0]];
      const values = output?.data as Float32Array | undefined;
      if (!values || values.length !== EMBEDDING_SIZE) throw new IdentityModelError("MODEL_OUTPUT_INVALID");
      return normalize(values);
    } finally {
      input.fill(0);
    }
  }

  async close(): Promise<void> {
    const session = this.session;
    this.session = null;
    await session?.release().catch(() => undefined);
  }
}
