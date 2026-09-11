import { describe, expect, it } from 'vitest';
import { FacePresenceDetector, MultipleFacesDetector, HeadPoseDetector, GazeProxyDetector } from '../src/detectors';
import { frameQuality, lightingScore } from '../src/vision/quality';
import { collector } from './helpers';

describe('FacePresenceDetector', () => {
  it('FACE_MISSING после порога; при плохом освещении quality/confidence ниже', () => {
    const c = collector();
    const det = new FacePresenceDetector({ missingSeconds: 3, emit: c.emit });
    for (let t = 0; t <= 4000; t += 500) det.update({ faces: 0, quality: 0.2 }, t);
    const open = c.list.find((e) => e.phase === 'open');
    expect(open?.eventType).toBe('FACE_MISSING');
    expect(open?.quality).toBeCloseTo(0.2);
    expect(open?.confidence).toBeCloseTo(0.6);
    det.update({ faces: 1, quality: 0.9 }, 5000);
    det.tick(6000);
    const close = c.list.find((e) => e.phase === 'close');
    expect(close?.endedAtMs).toBe(4000);
    expect(close?.payload.duration_ms).toBe(4000);
  });

  it('короткое отсутствие лица не даёт события', () => {
    const c = collector();
    const det = new FacePresenceDetector({ missingSeconds: 3, emit: c.emit });
    det.update({ faces: 0, quality: 1 }, 0);
    det.update({ faces: 0, quality: 1 }, 1000);
    det.update({ faces: 1, quality: 1 }, 2000);
    det.tick(5000);
    expect(c.list).toHaveLength(0);
  });
});

describe('frameQuality', () => {
  it('тёмный кадр даёт низкий lighting и score', () => {
    const w = 32;
    const h = 32;
    const dark = new Uint8ClampedArray(w * h * 4).fill(10);
    const q = frameQuality(dark, w, h, { step: 1 });
    expect(q.lighting).toBe(0);
    expect(q.score).toBeLessThan(0.3);
    expect(lightingScore(128)).toBe(1);
    expect(lightingScore(250)).toBe(0);
  });
});

describe('MultipleFacesDetector', () => {
  it('2+ лица с temporal confirmation → MULTIPLE_FACES с confidence второго лица', () => {
    const c = collector();
    const det = new MultipleFacesDetector({ confirmSeconds: 1.5, emit: c.emit });
    det.update({ faceScores: [0.9, 0.7], quality: 1 }, 0);
    det.update({ faceScores: [0.9, 0.7], quality: 1 }, 800);
    expect(c.list).toHaveLength(0);
    det.update({ faceScores: [0.9, 0.7], quality: 1 }, 1600);
    expect(c.list[0]?.eventType).toBe('MULTIPLE_FACES');
    expect(c.list[0]?.confidence).toBeCloseTo(0.7);
  });
});

describe('HeadPoseDetector (индивидуальная калибровка)', () => {
  it('калибруется по медиане и фиксирует HEAD_AWAY относительно baseline', () => {
    const c = collector();
    let calibrated = false;
    const det = new HeadPoseDetector({ awaySeconds: 4, calibrationSeconds: 5, minCalibrationSamples: 8, emit: c.emit, onCalibrated: () => (calibrated = true) });
    // студент сидит слегка повёрнутым (yaw 12°) — это норма для него
    for (let t = 0; t <= 5500; t += 500) det.update({ pose: { yaw: 12 + (t % 1000 === 0 ? 0.2 : -0.2), pitch: 3, roll: 0 }, quality: 1 }, t);
    expect(calibrated).toBe(true);
    expect(det.currentBaseline?.yaw).toBeCloseTo(12, 0);
    // отклонение 20° от baseline — ниже порога 30°
    for (let t = 6000; t <= 11000; t += 500) det.update({ pose: { yaw: 32, pitch: 3, roll: 0 }, quality: 1 }, t);
    expect(c.list).toHaveLength(0);
    // отклонение 45° — выше порога, дольше 4 с
    for (let t = 12000; t <= 17000; t += 500) det.update({ pose: { yaw: 57, pitch: 3, roll: 0 }, quality: 1 }, t);
    const open = c.list.find((e) => e.phase === 'open');
    expect(open?.eventType).toBe('HEAD_AWAY');
    expect(open?.severity).toBe('low');
    det.update({ pose: { yaw: 12, pitch: 3, roll: 0 }, quality: 1 }, 18000);
    det.tick(19000);
    expect(c.list.find((e) => e.phase === 'close')?.payload.baseline_yaw).toBeCloseTo(12, 0);
  });
});

describe('GazeProxyDetector', () => {
  it('GAZE_AWAY — только low severity и confidence ≤ 0.6', () => {
    const c = collector();
    const det = new GazeProxyDetector({ awaySeconds: 6, calibrationSeconds: 5, minCalibrationSamples: 8, emit: c.emit });
    for (let t = 0; t <= 5500; t += 500) det.update({ gaze: { x: 0, y: 0, valid: true }, quality: 1 }, t);
    expect(det.calibrated).toBe(true);
    for (let t = 6000; t <= 13000; t += 500) det.update({ gaze: { x: 0.9, y: 0, valid: true }, quality: 1 }, t);
    const open = c.list.find((e) => e.phase === 'open');
    expect(open?.eventType).toBe('GAZE_AWAY');
    expect(open?.severity).toBe('low');
    expect(open!.confidence).toBeLessThanOrEqual(0.6);
  });

  it('не считает gaze, если голова уже отвёрнута', () => {
    const c = collector();
    const det = new GazeProxyDetector({ awaySeconds: 6, calibrationSeconds: 1, minCalibrationSamples: 2, emit: c.emit });
    for (let t = 0; t <= 1500; t += 500) det.update({ gaze: { x: 0, y: 0, valid: true }, quality: 1 }, t);
    for (let t = 2000; t <= 10000; t += 500) det.update({ gaze: { x: 0.9, y: 0, valid: true }, quality: 1, headAway: true }, t);
    expect(c.list).toHaveLength(0);
  });
});
