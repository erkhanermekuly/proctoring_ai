import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FaceGeometry } from "../aiProtocol";
import { TEMPLATE, alignment, applySimilarity, estimateSimilarity, facePoints, type Point } from "./align";
import { buildTemplate, cosine, decide, normalize, tensorData } from "./embedding";
import { IdentityEngine, IdentityModelError } from "./engine";
import { CROP_SIZE, EMBEDDING_SIZE, IDENTITY_MODEL, IDENTITY_MODEL_VERSION, MATCH_THRESHOLD } from "./identityModel";
import { IdentityService, TEMPLATE_FRAMES, type TemplateSource } from "./service";
import reference from "./sface-reference.json";
import {
  bindEnrollment,
  deleteTemplate,
  deviceFingerprint,
  devicePublicKey,
  openTemplate,
  resetDevice,
  saveTemplate,
  signChallenge,
  templateStatus,
} from "./templateStore";

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

const MODEL_FILE = join(__dirname, "..", "..", "..", "public", IDENTITY_MODEL.path);

function geometry(points: Point[], width: number, height: number): FaceGeometry {
  return {
    box: { x: 0.3, y: 0.2, width: 0.4, height: 0.5 },
    keypoints: points.map(([x, y]) => ({ x: x / width, y: y / height })),
    score: 0.9,
  };
}

/** The pattern the OpenCV reference was computed for: R=(2x)%256, G=(2y)%256, B=(x+y)%256. */
function pattern(shift = 0): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(CROP_SIZE * CROP_SIZE * 4);
  for (let y = 0; y < CROP_SIZE; y += 1) {
    for (let x = 0; x < CROP_SIZE; x += 1) {
      const index = (y * CROP_SIZE + x) * 4;
      rgba[index] = (x * 2 + shift) % 256;
      rgba[index + 1] = (y * 2) % 256;
      rgba[index + 2] = (x + y) % 256;
      rgba[index + 3] = 255;
    }
  }
  return rgba;
}

function unit(seed: number): Float32Array {
  const values = new Float32Array(EMBEDDING_SIZE);
  let state = seed;
  for (let index = 0; index < EMBEDDING_SIZE; index += 1) {
    state = (state * 1664525 + 1013904223) % 4294967296;
    values[index] = state / 4294967296 - 0.5;
  }
  return normalize(values);
}

function crop(tag: number): ArrayBuffer {
  const bytes = new Uint8Array(CROP_SIZE * CROP_SIZE * 4);
  bytes[0] = tag;
  return bytes.buffer;
}

describe("face alignment", () => {
  it("recovers a rotation, scale and shift exactly", () => {
    const transform = { a: 0.4, b: 0.1, tx: -12, ty: 30 };
    const source: Point[] = [[100, 120], [180, 118], [140, 160], [141, 200]];
    const estimated = estimateSimilarity(source, source.map((point) => applySimilarity(transform, point)))!;
    expect(estimated.a).toBeCloseTo(0.4, 6);
    expect(estimated.b).toBeCloseTo(0.1, 6);
    expect(estimated.tx).toBeCloseTo(-12, 4);
    expect(estimated.ty).toBeCloseTo(30, 4);
  });

  it("maps the eyes, nose and mouth onto the 112x112 template", () => {
    // A face whose landmarks are the template scaled 3x and moved to (200, 90).
    const points = TEMPLATE.map(([x, y]) => [x * 3 + 200, y * 3 + 90] as Point);
    // BlazeFace order may list the eyes either way: they are ordered by position in the frame.
    const face = geometry([points[1], points[0], points[2], points[3]], 640, 480);
    const transform = alignment(face, 640, 480)!;
    facePoints(face, 640, 480)!.forEach((point, index) => {
      const [x, y] = applySimilarity(transform, point);
      expect(x).toBeCloseTo(TEMPLATE[index][0], 3);
      expect(y).toBeCloseTo(TEMPLATE[index][1], 3);
    });
  });

  it("treats a tiny, upside-down or incomplete face as unusable", () => {
    const tiny = TEMPLATE.map(([x, y]) => [x * 0.3 + 300, y * 0.3 + 200] as Point);
    expect(alignment(geometry(tiny, 640, 480), 640, 480)).toBeNull();
    const flipped = TEMPLATE.map(([x, y]) => [x * 3 + 200, 400 - y * 3] as Point);
    expect(alignment(geometry(flipped, 640, 480), 640, 480)).toBeNull();
    expect(alignment({ box: { x: 0, y: 0, width: 1, height: 1 }, keypoints: [], score: 1 }, 640, 480)).toBeNull();
    expect(alignment(null, 640, 480)).toBeNull();
  });
});

describe("identity model", () => {
  it("ships the model the registry describes and reproduces the OpenCV features", async () => {
    const bytes = readFileSync(MODEL_FILE);
    const engine = await IdentityEngine.create(bytes);
    const features = await engine.embed(pattern());
    expect(features).toHaveLength(EMBEDDING_SIZE);
    // The same weights and preprocessing as the server engine (cv2.FaceRecognizerSF.feature).
    expect(cosine(features, normalize(reference))).toBeGreaterThan(0.9999);
    await engine.close();
    await expect(engine.embed(pattern())).rejects.toBeInstanceOf(IdentityModelError);
  }, 60_000);

  it("refuses a model whose checksum differs", async () => {
    await expect(IdentityEngine.create(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ reason: "MODEL_HASH_MISMATCH" });
  });

  it("feeds RGB planes in the 0..255 range", () => {
    const data = tensorData(pattern());
    const plane = CROP_SIZE * CROP_SIZE;
    expect([data[1], data[plane + CROP_SIZE], data[2 * plane + CROP_SIZE + 1]]).toEqual([2, 2, 2]);
    expect(() => tensorData(new Uint8ClampedArray(16))).toThrow();
  });
});

describe("decision", () => {
  it("uses the SFace cosine threshold and builds a template only from consistent frames", () => {
    expect(MATCH_THRESHOLD).toBe(0.363);
    expect(decide(0.363)).toBe("MATCH");
    expect(decide(0.3629)).toBe("MISMATCH");
    const person = unit(1);
    expect(cosine(buildTemplate([person, person, person])!, person)).toBeCloseTo(1, 5);
    expect(buildTemplate([person, unit(2), person])).toBeNull();
    expect(buildTemplate([])).toBeNull();
  });
});

describe("identity service", () => {
  function setup(vectors: Record<number, Float32Array>) {
    const stored = new Map<string, Float32Array>();
    const store: TemplateSource = {
      open: vi.fn(async (owner) => (stored.has(owner) ? new Float32Array(stored.get(owner)!) : null)),
      save: vi.fn(async (owner, template) => {
        stored.set(owner, new Float32Array(template));
        return { expiresAt: 1_000 };
      }),
    };
    const embed = vi.fn(async (rgba: Uint8ClampedArray | Uint8Array) => new Float32Array(vectors[rgba[0]]));
    return { service: new IdentityService({ embed }, store), stored, embed };
  }

  const student = unit(11);
  const sameStudent = normalize(Array.from(student, (value, index) => value + (index % 2 ? 0.01 : -0.01)));
  const stranger = unit(99);

  it("enrolls from several consistent frames and matches only the enrolled person", async () => {
    const { service, stored } = setup({ 1: student, 2: sameStudent, 3: stranger });
    expect(await service.enroll("u1", [crop(1), crop(2)], 1_000)).toEqual({ ok: false, reason: "UNUSABLE" });
    expect(await service.enroll("u1", [crop(1), crop(3), crop(2)], 1_000)).toEqual({ ok: false, reason: "INCONSISTENT" });
    expect(stored.size).toBe(0);
    expect(await service.enroll("u1", [crop(1), crop(2), crop(1)], 1_000)).toEqual({ ok: true, expiresAt: 1_000 });
    expect((await service.verify("u1", crop(2))).decision).toBe("MATCH");
    expect((await service.verify("u1", crop(3))).decision).toBe("MISMATCH");
    expect(service.hasTrustedTemplate).toBe(true);
    // A wrong-sized buffer is not a face at all: it never counts as a mismatch.
    expect((await service.verify("u1", new ArrayBuffer(8))).decision).toBe("UNUSABLE");
  });

  it("is unavailable, not a mismatch, when there is no trusted template or the engine fails", async () => {
    const { service, embed } = setup({ 1: student });
    expect(await service.verify("nobody", crop(1))).toEqual({ decision: "UNAVAILABLE", reason: "NO_TEMPLATE" });
    expect(embed).not.toHaveBeenCalled();
    embed.mockRejectedValueOnce(new Error("wasm"));
    expect(await service.verify("nobody", crop(1), { baseline: true })).toEqual({ decision: "UNAVAILABLE", reason: "ENGINE" });
  });

  it("builds an in-memory start snapshot that only confirms continuity of presence", async () => {
    const { service, stored } = setup({ 1: student, 2: sameStudent, 3: stranger });
    for (let frame = 0; frame < TEMPLATE_FRAMES; frame += 1) {
      expect(await service.verify("u2", crop(frame % 2 ? 2 : 1), { baseline: true })).toEqual({ decision: "UNUSABLE", reason: "BASELINE" });
    }
    expect((await service.verify("u2", crop(1), { baseline: true })).decision).toBe("MATCH");
    expect((await service.verify("u2", crop(3), { baseline: true })).decision).toBe("MISMATCH");
    // The snapshot is never stored and is not a trusted template.
    expect(stored.size).toBe(0);
    expect(service.hasTrustedTemplate).toBe(false);
    service.forget();
    expect(await service.verify("u2", crop(1))).toEqual({ decision: "UNAVAILABLE", reason: "NO_TEMPLATE" });
  });

  it("keeps the template of a hybrid attempt in memory only and never starts a new one", async () => {
    const { service, stored, embed } = setup({ 1: student, 2: sameStudent, 3: stranger });
    expect(await service.verify("attempt-1", crop(1), { memoryOnly: true })).toEqual({ decision: "UNAVAILABLE", reason: "NO_TEMPLATE" });
    expect(embed).not.toHaveBeenCalled();
    expect(await service.remember("attempt-1", [crop(1), crop(3), crop(2)])).toEqual({ ok: false, reason: "INCONSISTENT" });
    const crops = [crop(1), crop(2), crop(1)];
    expect(await service.remember("attempt-1", crops)).toEqual({ ok: true });
    // The frames are wiped, nothing reaches the storage of the device.
    expect(crops.every((item) => new Uint8Array(item).every((value) => value === 0))).toBe(true);
    expect(stored.size).toBe(0);
    expect(service.hasTrustedTemplate).toBe(false);
    expect((await service.verify("attempt-1", crop(2), { memoryOnly: true })).decision).toBe("MATCH");
    expect((await service.verify("attempt-1", crop(3), { memoryOnly: true })).decision).toBe("MISMATCH");
    // Bound to one attempt.
    expect((await service.verify("attempt-2", crop(1), { memoryOnly: true })).reason).toBe("NO_TEMPLATE");
    service.forget();
    expect((await service.verify("attempt-1", crop(1), { memoryOnly: true })).reason).toBe("NO_TEMPLATE");
  });

  it("restarts the start snapshot when another person appears before it is complete", async () => {
    const { service } = setup({ 1: student, 2: sameStudent, 3: stranger });
    await service.verify("u3", crop(1), { baseline: true });
    await service.verify("u3", crop(3), { baseline: true });
    await service.verify("u3", crop(3), { baseline: true });
    await service.verify("u3", crop(3), { baseline: true });
    // Three consistent frames of the second person became the snapshot.
    expect((await service.verify("u3", crop(3), { baseline: true })).decision).toBe("MATCH");
    expect((await service.verify("u3", crop(1), { baseline: true })).decision).toBe("MISMATCH");
  });
});

describe("protected template store", () => {
  beforeEach(async () => {
    vi.useRealTimers();
    await resetDevice();
  });

  it("stores the template encrypted with a key that cannot be exported", async () => {
    const template = unit(5);
    const saved = await saveTemplate("student-1", template, 60_000);
    expect(saved).toMatchObject({ owner: "student-1", enrollmentId: null, modelVersion: IDENTITY_MODEL_VERSION });
    const reopened = (await openTemplate("student-1"))!;
    expect(Array.from(reopened)).toEqual(Array.from(template));

    const raw = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const request = indexedDB.open("proctoring-identity");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction(["templates", "keys"], "readonly");
        const record = tx.objectStore("templates").get("student-1");
        const key = tx.objectStore("keys").get("seal");
        tx.oncomplete = () => {
          request.result.close();
          resolve({ record: record.result, key: key.result.key });
        };
      };
    });
    const record = raw.record as { sealed: ArrayBuffer; iv: Uint8Array };
    const plain = Buffer.from(template.buffer).toString("hex");
    expect(Buffer.from(record.sealed).toString("hex")).not.toContain(plain.slice(0, 32));
    expect(record.sealed.byteLength).toBe(EMBEDDING_SIZE * 4 + 16);
    const key = raw.key as CryptoKey;
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
  });

  it("drops an expired template and never opens another owner's one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    await saveTemplate("student-2", unit(6), 5_000);
    expect(await openTemplate("student-3")).toBeNull();
    expect((await bindEnrollment("student-2", "enrollment-1", 1_003_000))?.expiresAt).toBe(1_003_000);
    expect((await templateStatus("student-2"))?.enrollmentId).toBe("enrollment-1");
    vi.setSystemTime(1_003_001);
    expect(await templateStatus("student-2")).toBeNull();
    expect(await openTemplate("student-2")).toBeNull();
    vi.setSystemTime(1_010_000);
    await saveTemplate("student-2", unit(6), 5_000);
    await deleteTemplate("student-2");
    expect(await openTemplate("student-2")).toBeNull();
  });

  it("binds the device with a key pair whose private half cannot leave the browser", async () => {
    const publicKey = await devicePublicKey();
    expect(publicKey).toMatch(/^[A-Za-z0-9_-]{100,200}$/);
    expect(await devicePublicKey()).toBe(publicKey);
    expect(await deviceFingerprint()).toMatch(/^[0-9a-f]{64}$/);
    const signature = await signChallenge("challenge-1");
    const spki = Buffer.from(publicKey.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    const imported = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    const raw = Buffer.from(signature.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    expect(raw).toHaveLength(64);
    const check = (text: string) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported, raw, new TextEncoder().encode(text));
    expect(await check("challenge-1")).toBe(true);
    expect(await check("challenge-2")).toBe(false);
    // A reset removes the key: the device must be enrolled again.
    await resetDevice();
    expect(await devicePublicKey()).not.toBe(publicKey);
  });
});
