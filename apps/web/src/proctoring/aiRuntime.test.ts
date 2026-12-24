import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientAiPipeline, selectAiBackend } from "./aiRuntime";
import type { AiWorkerRequest, AiWorkerResponse, DetectedObject } from "./aiProtocol";
import { meanLuminance, qualityFromLuminance } from "./aiProtocol";
import type { ClientEvent } from "./events";

const FACE_MODEL = "mediapipe-blazeface-short-range-f16@test";
const OBJECT_MODEL = "mediapipe-efficientdet-lite0-f16@test";

interface FakeWorkerOptions {
  /** null → движок недоступен. */
  faceCount: number | null;
  objects?: DetectedObject[];
  objectDetection?: boolean;
  engine?: "mediapipe" | "shape-detection";
}

/** Имитация воркера: отвечает на init и на каждый кадр без задержки. */
class FakeWorker extends EventTarget {
  requests: AiWorkerRequest[] = [];
  terminated = false;
  constructor(private readonly options: FakeWorkerOptions) {
    super();
  }
  postMessage(message: AiWorkerRequest): void {
    this.requests.push(message);
    const objectDetection = this.options.objectDetection ?? false;
    const models = { face: FACE_MODEL, objects: objectDetection ? OBJECT_MODEL : null };
    if (message.type === "init") {
      this.reply(
        this.options.faceCount === null
          ? { type: "unavailable", reason: "MediaPipe: wasm failed; FaceDetector (Shape Detection API) is not available" }
          : {
              type: "ready",
              backend: message.backend,
              engine: this.options.engine ?? "mediapipe",
              modelVersion: FACE_MODEL,
              models,
              capabilities: { faceDetection: true, objectDetection, quality: true },
            },
      );
    } else {
      this.reply({
        type: "observation",
        faceCount: this.options.faceCount ?? 0,
        confidence: 0.8,
        quality: 0.9,
        objects: this.options.objects ?? [],
        objectsChecked: objectDetection,
        timestampMs: message.timestampMs,
        modelVersion: FACE_MODEL,
        models,
        inferenceMs: 12,
        // The worker cuts the aligned face only on request and only for one usable face.
        ...(message.crop ? { faceCrop: this.options.faceCount === 1 ? new ArrayBuffer(112 * 112 * 4) : null } : {}),
      });
    }
  }
  terminate(): void {
    this.terminated = true;
  }
  private reply(message: AiWorkerResponse): void {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: message })));
  }
}

const video = { readyState: 4, videoWidth: 640, videoHeight: 480 } as unknown as HTMLVideoElement;

describe("AI runtime fallback", () => {
  it("falls back to WASM when WebGPU is unavailable", async () => {
    vi.stubGlobal("navigator", {});
    expect(await selectAiBackend()).toBe("wasm");
    vi.unstubAllGlobals();
  });
});

describe("frame quality", () => {
  it("maps luminance to scene quality", () => {
    expect(qualityFromLuminance(0.5)).toBe(1);
    expect(qualityFromLuminance(0.25)).toBe(1);
    expect(qualityFromLuminance(0.15)).toBeCloseTo(0.5);
    expect(qualityFromLuminance(0.02)).toBe(0);
    expect(qualityFromLuminance(0.85)).toBeCloseTo(0.5);
    expect(qualityFromLuminance(0.99)).toBe(0);
    expect(qualityFromLuminance(Number.NaN)).toBe(0);
  });

  it("computes mean luminance of RGBA pixels", () => {
    expect(meanLuminance(new Uint8ClampedArray([0, 0, 0, 255, 255, 255, 255, 255]))).toBeCloseTo(0.5);
    expect(meanLuminance(new Uint8ClampedArray([]))).toBe(0);
  });
});

describe("client AI pipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("feeds worker observations into the temporal detector and reports the model version", async () => {
    const worker = new FakeWorker({ faceCount: 0 });
    const emit = vi.fn();
    const statuses: string[] = [];
    const pipeline = new ClientAiPipeline({
      source: video,
      emit,
      backend: "wasm",
      createWorker: () => worker as unknown as Worker,
      onStatus: (status) => statuses.push(status),
      missingMs: 2_000,
    });
    expect(pipeline.status).toBe("stopped");
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pipeline.status).toBe("ready");
    // Without `trackLips` the lips are not measured at all.
    expect(worker.requests[0]).toEqual({ type: "init", backend: "wasm", objects: true, headPose: false });
    expect(pipeline.info?.engine).toBe("mediapipe");

    await vi.advanceTimersByTimeAsync(3_000);
    const frames = worker.requests.filter((request) => request.type === "frame");
    expect(frames.length).toBeGreaterThan(5);
    expect(frames.length).toBeLessThanOrEqual(31);
    expect(emit).toHaveBeenCalledOnce();
    const event = emit.mock.calls[0][0] as ClientEvent;
    expect(event.event_type).toBe("FACE_MISSING");
    expect(event.model_version).toBe(FACE_MODEL);
    expect(pipeline.fps).toBeGreaterThanOrEqual(2);
    expect(pipeline.fps).toBeLessThanOrEqual(10);

    pipeline.stop();
    expect(pipeline.status).toBe("stopped");
    expect(worker.terminated).toBe(true);
    expect(statuses).toEqual(["starting", "ready", "stopped"]);
    const sent = worker.requests.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(worker.requests.length).toBe(sent);
  });

  it("confirms a phone only after sustained detections and tags the object model version", async () => {
    const worker = new FakeWorker({
      faceCount: 1,
      objectDetection: true,
      objects: [{ label: "phone", confidence: 0.7 }, { label: "book", confidence: 0.3 }],
    });
    const emit = vi.fn();
    const ready = vi.fn();
    const pipeline = new ClientAiPipeline({
      source: video,
      emit,
      backend: "wasm",
      createWorker: () => worker as unknown as Worker,
      objectConfirmationMs: 1_500,
      onReady: ready,
    });
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledWith(
      expect.objectContaining({ models: { face: FACE_MODEL, objects: OBJECT_MODEL } }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(emit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    const types = emit.mock.calls.map((call) => (call[0] as ClientEvent).event_type);
    expect(types).toEqual(["PHONE_DETECTED"]);
    const phone = emit.mock.calls[0][0] as ClientEvent;
    expect(phone.model_version).toBe(OBJECT_MODEL);
    expect(phone.source).toBe("client_ai");
    expect(phone.confidence).toBeCloseTo(0.7 * 0.9);
    pipeline.stop();
  });

  it("reports unavailable when no engine can start and sends no frames", async () => {
    const worker = new FakeWorker({ faceCount: null });
    const emit = vi.fn();
    const pipeline = new ClientAiPipeline({
      source: video,
      emit,
      backend: "cpu",
      createWorker: () => worker as unknown as Worker,
    });
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pipeline.status).toBe("unavailable");
    expect(pipeline.reason).toContain("MediaPipe");
    expect(worker.requests.filter((request) => request.type === "frame")).toHaveLength(0);
    expect(emit).not.toHaveBeenCalled();
    pipeline.stop();
  });

  it("gives up when the engine never answers init", async () => {
    const silent = new (class extends EventTarget {
      postMessage(): void {}
      terminate(): void {}
    })();
    const pipeline = new ClientAiPipeline({
      source: video,
      emit: vi.fn(),
      backend: "wasm",
      createWorker: () => silent as unknown as Worker,
    });
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(46_000);
    expect(pipeline.status).toBe("unavailable");
    pipeline.stop();
  });
});

describe("aligned face for the on-device identity check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function started(faceCount: number) {
    const worker = new FakeWorker({ faceCount });
    const observations: unknown[] = [];
    const pipeline = new ClientAiPipeline({
      source: video,
      emit: vi.fn(),
      backend: "wasm",
      createWorker: () => worker as unknown as Worker,
      onObservation: (observation) => observations.push(observation),
    });
    await pipeline.start();
    await vi.advanceTimersByTimeAsync(0);
    return { worker, pipeline, observations };
  }

  it("asks the worker for a crop only on request and hands it to one caller", async () => {
    const { worker, pipeline, observations } = await started(1);
    await vi.advanceTimersByTimeAsync(1_000);
    const frames = () => worker.requests.filter((request) => request.type === "frame");
    expect(frames().some((request) => request.type === "frame" && request.crop)).toBe(false);

    const first = pipeline.requestFaceCrop();
    const second = pipeline.requestFaceCrop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await first)?.byteLength).toBe(112 * 112 * 4);
    expect(await second).toBeNull();
    expect(frames().filter((request) => request.type === "frame" && request.crop)).toHaveLength(1);
    // The crop is not part of the observation passed to the rest of the app.
    expect(observations.every((observation) => !("faceCrop" in (observation as object)))).toBe(true);
    pipeline.stop();
  });

  it("returns null for an unusable frame, after a stop and before the engine is ready", async () => {
    const { pipeline } = await started(0);
    const unusable = pipeline.requestFaceCrop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await unusable).toBeNull();
    const pending = pipeline.requestFaceCrop();
    pipeline.stop();
    expect(await pending).toBeNull();
    expect(await pipeline.requestFaceCrop()).toBeNull();
  });
});
