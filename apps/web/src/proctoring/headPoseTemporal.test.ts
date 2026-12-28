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

const sample = (yaw: number | null, extra: Partial<{ faceCount: number; quality: number; pitch: number | null }> = {}) => ({
  yaw,
  ...(extra.pitch === undefined ? {} : { pitch: extra.pitch }),
  faceCount: extra.faceCount ?? 1,
  confidence: 0.95,
  quality: extra.quality ?? 0.9,
});

/** Детектор с короткой калибровкой: голова прямо, наклон −4° (камера чуть выше лица). */
function calibrated(emit: (event: unknown) => void) {
  const detector = new HeadPoseTemporalDetector(emit as never, "face-v1", { calibrationMs: 1_000, minCalibrationSamples: 3 });
  for (let t = 0; t <= 1_000; t += 250) detector.observe(sample(0, { pitch: -4 }), t);
  return detector;
}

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
    expect(event.model_version).toBe("face-v1+head-pose-v2");
  });

  it("ignores low-quality frames and frames with several faces", () => {
    const emit = vi.fn();
    const detector = new HeadPoseTemporalDetector(emit, "face-v1", { calibrationMs: 1_000, minCalibrationSamples: 2 });
    for (let t = 0; t <= 1_000; t += 500) detector.observe(sample(0), t);
    for (let t = 1_500; t <= 6_000; t += 500) detector.observe(sample(0.8, { quality: 0.1 }), t);
    for (let t = 6_500; t <= 11_000; t += 500) detector.observe(sample(0.8, { faceCount: 2 }), t);
    expect(emit).not.toHaveBeenCalled();
  });

  it("reports a head held down against the student's own starting position", () => {
    const emit = vi.fn();
    const detector = calibrated(emit);
    expect(detector.pitchBaselineValue).toBeCloseTo(-4);
    // Нижний край экрана: голова опущена на 6° от исходного положения — не событие.
    for (let t = 1_250; t <= 6_000; t += 250) detector.observe(sample(0, { pitch: -10 }), t);
    expect(emit).not.toHaveBeenCalled();
    // Короткий взгляд на стол (< 3 с) — не событие.
    for (let t = 6_250; t <= 8_000; t += 250) detector.observe(sample(0, { pitch: -19 }), t);
    detector.observe(sample(0, { pitch: -4 }), 8_250);
    expect(emit).not.toHaveBeenCalled();
    for (let t = 8_500; t <= 11_500; t += 250) detector.observe(sample(0, { pitch: -19 }), t);
    for (let t = 11_750; t <= 15_000; t += 250) detector.observe(sample(0, { pitch: -22 }), t);
    expect(emit).toHaveBeenCalledOnce();
    const event = emit.mock.calls[0][0];
    expect(event).toMatchObject({ event_type: "HEAD_AWAY", severity: "low", model_version: "face-v1+head-pose-v2" });
    expect(event.payload).toEqual({ duration_ms: 3_000, pitch_delta: -15, pitch_baseline: -4, direction: "down" });
    // Глаза в событие не попадают: только положение головы.
    expect(JSON.stringify(event)).not.toMatch(/eye/i);
  });

  it("does not report looking up, nor a head lowered while the student types", () => {
    const emit = vi.fn();
    const detector = calibrated(emit);
    for (let t = 1_250; t <= 6_000; t += 250) detector.observe(sample(0, { pitch: 30 }), t);
    expect(emit).not.toHaveBeenCalled();
    // Печатает, глядя на клавиатуру: нажатия чаще, чем раз в две секунды.
    for (let t = 6_250; t <= 16_000; t += 250) {
      if (t % 1_500 === 250) detector.noteTyping(t - 100);
      detector.observe(sample(0, { pitch: -20 }), t);
    }
    expect(emit).not.toHaveBeenCalled();
    // Перестал печатать и продолжает смотреть вниз: 2 с паузы после клавиши и 3 с наклона.
    for (let t = 16_250; t <= 21_000; t += 250) detector.observe(sample(0, { pitch: -20 }), t);
    expect(emit).toHaveBeenCalledOnce();
    expect(Date.parse(emit.mock.calls[0][0].started_at)).toBeGreaterThanOrEqual(15_150 + 2_000);
  });

  it("keeps a lowered head through frames without a pitch estimate and works without pitch at all", () => {
    const emit = vi.fn();
    const detector = calibrated(emit);
    for (let t = 1_250; t <= 2_500; t += 250) detector.observe(sample(0, { pitch: -20 }), t);
    // Сетка лица не построилась на несколько кадров: эпизод не подтверждён и не сброшен.
    for (let t = 2_750; t <= 3_500; t += 250) detector.observe(sample(0, { pitch: null }), t);
    for (let t = 3_750; t <= 4_500; t += 250) detector.observe(sample(0, { pitch: -20 }), t);
    expect(emit).toHaveBeenCalledOnce();
    // Долгий разрыв в оценке наклона начинает эпизод заново.
    for (let t = 4_750; t <= 8_000; t += 250) detector.observe(sample(0, { pitch: null }), t);
    detector.observe(sample(0, { pitch: -4 }), 8_250);
    for (let t = 8_500; t <= 9_500; t += 250) detector.observe(sample(0, { pitch: -20 }), t);
    for (let t = 9_750; t <= 12_000; t += 250) detector.observe(sample(0, { pitch: null }), t);
    for (let t = 12_250; t <= 13_000; t += 250) detector.observe(sample(0, { pitch: -20 }), t);
    expect(emit).toHaveBeenCalledOnce();

    // Модель сетки лица не загрузилась: поворот в сторону работает как раньше.
    const yawOnly = new HeadPoseTemporalDetector(emit, "face-v1", { calibrationMs: 1_000, minCalibrationSamples: 3 });
    for (let t = 0; t <= 1_000; t += 250) yawOnly.observe(sample(0), t);
    expect(yawOnly.pitchBaselineValue).toBeNull();
    for (let t = 1_250; t <= 4_500; t += 250) yawOnly.observe(sample(0.6), t);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[1][0].payload.direction).toBe("left");
  });

  it("sends one event when the head is turned and lowered at once", () => {
    const emit = vi.fn();
    const detector = calibrated(emit);
    for (let t = 1_250; t <= 9_000; t += 250) detector.observe(sample(0.6, { pitch: -20 }), t);
    expect(emit).toHaveBeenCalledOnce();
  });
});
