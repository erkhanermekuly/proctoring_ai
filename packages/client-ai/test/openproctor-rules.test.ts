import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SENSITIVITY,
  deriveRuntimeSensitivityThresholds,
  resolveSensitivity,
  scaleThreshold,
  buildPhoneRules,
  PhoneEvidenceWindow,
  deduplicateDetections,
  mergePasses,
  passCrops,
  bboxIoU,
  eyeAspectRatio,
  measureGaze,
  blinkStep,
  newBlinkState,
  euclideanDistance,
  byteRms,
  VIOLATION_SPECS,
  type CocoDetection,
  type FaceLandmarks,
  type Point,
} from '../src';

const near = (v: number, d = 6): number => Number(v.toFixed(d));

describe('чувствительность (порт proctoringSensitivity.ts OpenProctorAI)', () => {
  it('крайние точки lerp: 0 — мягко, 100 — строго', () => {
    const lo = deriveRuntimeSensitivityThresholds({ ...DEFAULT_SENSITIVITY, gazeSensitivity: 0, headMovementSensitivity: 0, phoneDetectionSensitivity: 0, multiplePersonSensitivity: 0, audioSensitivity: 0, tabSwitchSensitivity: 0 });
    expect(lo).toMatchObject({ headOffsetThreshold: 0.24, eyeOffsetThreshold: 0.18, multipleFaceScoreThreshold: 0.45, audioRmsThreshold: 0.045, audioViolationDebounceMs: 10000, tabSwitchDebounceMs: 4000, gazeViolationDebounceMs: 14000, objectViolationDebounceMs: 14000, multipleFacesViolationDebounceMs: 7000, phoneObserveMultiplier: 1.35, phoneTriggerMultiplier: 1.3 });
    const hi = deriveRuntimeSensitivityThresholds({ ...DEFAULT_SENSITIVITY, gazeSensitivity: 100, headMovementSensitivity: 100, phoneDetectionSensitivity: 100, multiplePersonSensitivity: 100, audioSensitivity: 100, tabSwitchSensitivity: 100 });
    expect(near(hi.headOffsetThreshold)).toBe(0.1);
    expect(near(hi.eyeOffsetThreshold)).toBe(0.07);
    expect(near(hi.multipleFaceScoreThreshold)).toBe(0.2);
    expect(near(hi.audioRmsThreshold)).toBe(0.018);
    expect(hi).toMatchObject({ audioViolationDebounceMs: 3000, tabSwitchDebounceMs: 600, gazeViolationDebounceMs: 4000, objectViolationDebounceMs: 5000, multipleFacesViolationDebounceMs: 2000 });
    expect(near(hi.phoneObserveMultiplier)).toBe(0.65);
    expect(near(hi.phoneTriggerMultiplier)).toBe(0.7);
  });

  it('значения по умолчанию OpenProctorAI и выход за диапазон', () => {
    const t = deriveRuntimeSensitivityThresholds(DEFAULT_SENSITIVITY);
    expect(t.objectDetectionMinScore).toBe(0.25);
    expect(t.tabSwitchDebounceMs).toBe(Math.round(4000 + (600 - 4000) * 0.7));
    expect(t.gazeViolationDebounceMs).toBe(Math.round(14000 + (4000 - 14000) * 0.55));
    const clamped = deriveRuntimeSensitivityThresholds({ ...DEFAULT_SENSITIVITY, gazeSensitivity: 250 });
    expect(near(clamped.eyeOffsetThreshold)).toBe(0.07);
    expect(scaleThreshold(0.1, 10, 0.06, 0.55)).toBe(0.55);
    expect(scaleThreshold(0.1, 0.1, 0.06, 0.55)).toBe(0.06);
  });

  it('resolveSensitivity: snake_case политики, границы, detect_noise', () => {
    const s = resolveSensitivity({ gaze_sensitivity: 80, object_confidence: 0.95, audio_sensitivity: -5, detect_noise: false, unknown: 1 });
    expect(s.gazeSensitivity).toBe(80);
    expect(s.objectConfidence).toBe(0.85);
    expect(s.audioSensitivity).toBe(0);
    expect(s.detectNoise).toBe(false);
    expect(s.tabSwitchSensitivity).toBe(70);
    expect(resolveSensitivity(null)).toEqual(DEFAULT_SENSITIVITY);
  });
});

describe('правила телефона и предметов', () => {
  const rules = buildPhoneRules(deriveRuntimeSensitivityThresholds(DEFAULT_SENSITIVITY));

  it('классовые пороги масштабируются слайдером телефона (60 по умолчанию)', () => {
    // observe× = 1.35 − 0.7·0.6 = 0.93; trigger× = 1.3 − 0.6·0.6 = 0.94
    expect(near(rules['cell phone']!.observeThreshold)).toBe(near(0.08 * 0.93));
    expect(near(rules['cell phone']!.triggerThreshold)).toBe(near(0.1 * 0.94));
    expect(near(rules.book!.triggerThreshold)).toBe(near(0.24 * 0.94));
    expect(Object.keys(rules).sort()).toEqual(['book', 'cell phone', 'keyboard', 'mouse', 'remote', 'tv']);
  });

  it('одно слабое наблюдение не срабатывает, второе в окне 6.5 с — срабатывает', () => {
    const w = new PhoneEvidenceWindow();
    const weak = [{ class: 'remote', score: 0.15 }];
    const first = w.observe(weak, rules, 0);
    expect(first.phoneLike).toHaveLength(1);
    expect(first.suspicious).toHaveLength(0);
    expect(w.observe(weak, rules, 2000).suspicious).toEqual([{ class: 'remote', score: 0.15, count: 2 }]);
  });

  it('наблюдение ≥ порога срабатывания — сразу; вне окна 6.5 с старые наблюдения забываются', () => {
    const w = new PhoneEvidenceWindow();
    expect(w.observe([{ class: 'cell phone', score: 0.4 }], rules, 0).suspicious[0]).toMatchObject({ class: 'cell phone', count: 1 });
    const w2 = new PhoneEvidenceWindow();
    w2.observe([{ class: 'mouse', score: 0.16 }], rules, 0);
    expect(w2.observe([{ class: 'mouse', score: 0.16 }], rules, 7000).suspicious).toHaveLength(0);
  });

  it('ниже порога наблюдения и посторонние классы игнорируются', () => {
    const w = new PhoneEvidenceWindow();
    const r = w.observe([{ class: 'cell phone', score: 0.01 }, { class: 'person', score: 0.99 }, { class: 'cup', score: 0.9 }], rules, 0);
    expect(r.phoneLike).toHaveLength(0);
  });

  it('dedup по IoU 0.4 внутри класса, mergePasses фильтрует и сортирует', () => {
    const a: CocoDetection = { class: 'cell phone', score: 0.5, bbox: [0, 0, 100, 100] };
    const b: CocoDetection = { class: 'cell phone', score: 0.3, bbox: [10, 10, 100, 100] };
    const c: CocoDetection = { class: 'book', score: 0.6, bbox: [10, 10, 100, 100] };
    expect(bboxIoU(a.bbox, b.bbox)).toBeGreaterThan(0.4);
    expect(deduplicateDetections([b, a, c]).map((d) => d.score)).toEqual([0.6, 0.5]);
    expect(mergePasses([[a], [b], [c, { class: 'tv', score: 0.1, bbox: [500, 500, 5, 5] }]], 0.25)).toEqual([
      { class: 'book', score: 0.6 },
      { class: 'cell phone', score: 0.5 },
    ]);
  });

  it('кропы проходов: центр 62 %, верхние углы 55 %', () => {
    expect(passCrops(1000, 500)).toEqual({ center: [190, 95, 620, 310], upperRight: [450, 0, 550, 275], upperLeft: [0, 0, 550, 275] });
  });
});

describe('геометрия лица face-api.js', () => {
  const eye = (open: number): Point[] => [
    { x: 0, y: 0 },
    { x: 1, y: -open },
    { x: 2, y: -open },
    { x: 3, y: 0 },
    { x: 2, y: open },
    { x: 1, y: open },
  ];
  const face = (noseX: number, eyeShift = 0): FaceLandmarks => ({
    jaw: [{ x: 0, y: 0 }, { x: 50, y: 60 }, { x: 100, y: 0 }],
    nose: [{ x: noseX, y: 30 }, { x: noseX, y: 40 }, { x: noseX, y: 50 }],
    leftEye: eye(1).map((p) => ({ x: p.x + 30 + eyeShift, y: p.y + 20 })),
    rightEye: eye(1).map((p) => ({ x: p.x + 67 + eyeShift, y: p.y + 20 })),
  });

  it('EAR и сверка дескрипторов', () => {
    expect(eyeAspectRatio(eye(0.3))).toBeCloseTo(0.2, 5);
    expect(eyeAspectRatio(eye(1.5))).toBeCloseTo(1, 5);
    expect(euclideanDistance([0, 3], [4, 0])).toBe(5);
  });

  it('отведение взгляда: смещение носа или глаз относительно центра челюсти', () => {
    const straight = measureGaze(face(50), 0.18, 0.12)!;
    expect(straight.away).toBe(false);
    expect(straight.headOffset).toBe(0);
    const turned = measureGaze(face(75), 0.18, 0.12)!;
    expect(turned.headOffset).toBeCloseTo(0.25, 5);
    expect(turned.away).toBe(true);
    expect(measureGaze(face(50, 15), 0.18, 0.12)!.away).toBe(true);
    expect(measureGaze({ jaw: [], nose: [], leftEye: [], rightEye: [] }, 0.1, 0.1)).toBeNull();
  });

  it('blink-liveness: закрытый → открытый глаз, либо смещение рамки > 6 px', () => {
    const mk = (open: number, x = 0) => ({ box: { x, y: 0, width: 100, height: 100 }, score: 0.9, landmarks: { jaw: [], nose: [], leftEye: eye(open), rightEye: eye(open) }, descriptor: null });
    let s = blinkStep(newBlinkState(), mk(1.5));
    s = blinkStep(s, mk(0.3));
    expect(s.wasClosed && !s.blinked).toBe(true);
    s = blinkStep(s, mk(1.5));
    expect(s.blinked).toBe(true);
    let m = blinkStep(newBlinkState(), mk(1.5, 0));
    m = blinkStep(m, mk(1.5, 7));
    expect(m.moved).toBe(true);
    expect(blinkStep(newBlinkState(), null)).toEqual(newBlinkState());
  });
});

describe('аудио и маппинг нарушений', () => {
  it('RMS байтового сигнала', () => {
    expect(byteRms(new Uint8Array([128, 128, 128]))).toBe(0);
    expect(byteRms(new Uint8Array([0, 0]))).toBe(1);
    expect(byteRms([])).toBe(0);
  });

  it('типы OpenProctorAI → каталог Proctor, severity_score calculate_severity', () => {
    expect(VIOLATION_SPECS.phone_detected).toMatchObject({ eventType: 'PHONE_DETECTED', opSeverity: 4 });
    expect(VIOLATION_SPECS.object_detected).toMatchObject({ eventType: 'BOOK_PAPER_DETECTED', opSeverity: 1 });
    expect(VIOLATION_SPECS.multiple_faces).toMatchObject({ eventType: 'MULTIPLE_FACES', opSeverity: 5, confidence: 0.95 });
    expect(VIOLATION_SPECS.face_substitution).toMatchObject({ eventType: 'IDENTITY_MISMATCH', opSeverity: 5, confidence: 0.8 });
    expect(VIOLATION_SPECS.face_missing).toMatchObject({ eventType: 'FACE_MISSING', opSeverity: 4, confidence: 0.5 });
    expect(VIOLATION_SPECS.gaze_away).toMatchObject({ eventType: 'GAZE_AWAY', opSeverity: 1, confidence: 0.6 });
    expect(VIOLATION_SPECS.voice_detected).toMatchObject({ eventType: 'VOICE_ACTIVITY', opSeverity: 3, confidence: 0.7 });
    expect(VIOLATION_SPECS.tab_switch).toMatchObject({ opSeverity: 2, confidence: 0.95 });
  });
});
