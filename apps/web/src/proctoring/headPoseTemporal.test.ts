import { describe, expect, it, vi } from "vitest";

import { largestFace, yawProxy, type FaceGeometry } from "./aiProtocol";
import { HeadPoseTemporalDetector } from "./headPoseTemporal";

/** Лицо с носом, смещённым от середины глаз на `shift` межзрачковых расстояний. */
function face(shift: number): FaceGeometry {
  const right = 0.4;
  const left = 0.5;
  return {
    box: { x: 0.35, y: 0.3, width: 0.3, height: 0.35 },
    keypoints: [
      { x: right, y: 0.4 },
      { x: left, y: 0.4 },
      { x: (right + left) / 2 + shift * (left - right), y: 0.5 },
    ],
    score: 0.95,
  };
}

const sample = (yaw: number | null, extra: Partial<{ faceCount: number; quality: number }> = {}) => ({
  yaw,
  faceCount: extra.faceCount ?? 1,
  confidence: 0.95,
  quality: extra.quality ?? 0.9,
});

describe("yaw proxy and largest face", () => {
  it("measures nose offset in interocular distances", () => {
    expect(yawProxy(face(0))).toBeCloseTo(0);
    expect(yawProxy(face(0.3))).toBeCloseTo(0.3);
    expect(yawProxy(null)).toBeNull();
  });

  it("picks the largest detection and normalises its box", () => {
    const small = { categories: [{ score: 0.9 }], boundingBox: { originX: 0, originY: 0, width: 64, height: 64 }, keypoints: face(0).keypoints };
    const big = { categories: [{ score: 0.8 }], boundingBox: { originX: 320, originY: 120, width: 256, height: 256 }, keypoints: face(0.1).keypoints };
    const result = largestFace([small, big], 640, 480);
    expect(result?.box.width).toBeCloseTo(0.4);
    expect(result?.score).toBeCloseTo(0.8);
    expect(largestFace([], 640, 480)).toBeNull();
  });
});

describe("HEAD_AWAY temporal detector", () => {
  it("calibrates per student and requires a sustained turn", () => {
    const emit = vi.fn();
    const detector = new HeadPoseTemporalDetector(emit, "face-v1", { calibrationMs: 2_000, minCalibrationSamples: 4 });
    // Камера сбоку: «прямо» для этого студента — yaw 0.2, это не нарушение.
    for (let t = 0; t <= 2_000; t += 500) detector.observe(sample(0.2), t);
    expect(detector.baseline).toBeCloseTo(0.2);
    for (let t = 2_500; t <= 6_000; t += 500) detector.observe(sample(0.22), t);
    expect(emit).not.toHaveBeenCalled();
    // Короткий поворот (< 3 с) — не событие.
    for (let t = 6_500; t <= 8_000; t += 500) detector.observe(sample(0.7), t);
    detector.observe(sample(0.2), 8_500);
    expect(emit).not.toHaveBeenCalled();
    for (let t = 9_000; t <= 12_500; t += 500) detector.observe(sample(-0.3), t);
    expect(emit).toHaveBeenCalledOnce();
    const event = emit.mock.calls[0][0];
    expect(event.event_type).toBe("HEAD_AWAY");
    expect(event.severity).toBe("low");
    expect(event.payload.duration_ms).toBeGreaterThanOrEqual(3_000);
    expect(event.payload.direction).toBe("right");
    expect(event.model_version).toContain("yaw-proxy");
  });

  it("ignores low-quality frames and frames with several faces", () => {
    const emit = vi.fn();
    const detector = new HeadPoseTemporalDetector(emit, "face-v1", { calibrationMs: 1_000, minCalibrationSamples: 2 });
    for (let t = 0; t <= 1_000; t += 500) detector.observe(sample(0), t);
    for (let t = 1_500; t <= 6_000; t += 500) detector.observe(sample(0.8, { quality: 0.1 }), t);
    for (let t = 6_500; t <= 11_000; t += 500) detector.observe(sample(0.8, { faceCount: 2 }), t);
    expect(emit).not.toHaveBeenCalled();
  });
});
