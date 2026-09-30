import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MODELS, OBJECT_LABELS } from "./aiModels";

const PUBLIC_DIR = join(__dirname, "..", "..", "public");

describe("client AI model registry", () => {
  it("ships every registered model with a matching checksum", () => {
    for (const model of MODELS) {
      const file = join(PUBLIC_DIR, model.path);
      expect(existsSync(file), `${model.path} is missing from public/`).toBe(true);
      expect(statSync(file).size).toBeGreaterThan(10_000);
      const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
      expect(digest, `${model.path} changed: update aiModels.ts and MODELS.md`).toBe(model.sha256);
      expect(model.version).toContain(model.sha256.slice(0, 8));
      expect(model.license).toBe("Apache-2.0");
    }
  });

  it("ships the MediaPipe WASM runtime the worker loads", () => {
    const wasmDir = join(__dirname, "..", "..", "node_modules", "@mediapipe", "tasks-vision", "wasm");
    for (const name of ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "vision_wasm_nosimd_internal.wasm"]) {
      expect(existsSync(join(wasmDir, name)), name).toBe(true);
    }
  });

  it("maps only the COCO classes the risk model understands", () => {
    expect(OBJECT_LABELS).toEqual({ "cell phone": "phone", book: "book" });
  });
});
