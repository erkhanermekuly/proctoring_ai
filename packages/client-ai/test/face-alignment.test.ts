import { describe, expect, it } from 'vitest';
import { FACE_TEMPLATE_112, applyTransform, faceKeypoints, similarityTransform } from '../src/vision/align';
import { alignmentMatrix, calibrationFromManifest } from '../src/workers/embedder-task';
import { matchScore, verifyEmbedding } from '../src/identity';
import { IdentityDriftDetector } from '../src/detectors/identity-drift';
import { collector } from './helpers';

// калибровка MobileFaceNet на LFW train (scripts/calibrate-face-embedder.py)
const PLATT = { method: 'platt' as const, a: 31.4549, b: -9.6379 };

describe('выравнивание лица по 5 точкам (шаблон ArcFace)', () => {
  it('Умеяма совпадает с эталонной реализацией калибровки (numpy) на тех же точках', () => {
    const src: [number, number][] = [[210, 175], [330, 182], [268, 245], [222, 300], [318, 305]];
    const m = similarityTransform(src, FACE_TEMPLATE_112);
    // numpy: [[0.314171, 0.008938, -30.831803], [-0.008938, 0.314171, -1.530454]] → canvas (a, b, c, d, e, f)
    const expected = [0.314171, -0.008938, 0.008938, 0.314171, -30.831803, -1.530454];
    m.forEach((v, i) => expect(v).toBeCloseTo(expected[i]!, 5));
  });

  it('восстанавливает известное подобие: поворот, масштаб и сдвиг', () => {
    const angle = (20 * Math.PI) / 180;
    const [s, tx, ty] = [1.7, 12, -5];
    const warp = ([x, y]: readonly [number, number]): [number, number] => [s * (Math.cos(angle) * x - Math.sin(angle) * y) + tx, s * (Math.sin(angle) * x + Math.cos(angle) * y) + ty];
    const dst = FACE_TEMPLATE_112.map(warp);
    const m = similarityTransform(FACE_TEMPLATE_112, dst);
    FACE_TEMPLATE_112.forEach((p, i) => {
      const [x, y] = applyTransform(m, p);
      expect(x).toBeCloseTo(dst[i]![0], 6);
      expect(y).toBeCloseTo(dst[i]![1], 6);
    });
  });

  it('ключевые точки упорядочены по изображению и берут центры радужек при 478 точках', () => {
    const lm = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
    lm[468] = { x: 0.62, y: 0.4 }; // радужка «правее» по кадру
    lm[473] = { x: 0.38, y: 0.41 };
    lm[1] = { x: 0.5, y: 0.55 };
    lm[61] = { x: 0.6, y: 0.7 };
    lm[291] = { x: 0.4, y: 0.71 };
    const kp = faceKeypoints(lm)!;
    expect(kp[0]).toEqual([0.38, 0.41]); // левый по кадру глаз
    expect(kp[1]).toEqual([0.62, 0.4]);
    expect(kp[2]).toEqual([0.5, 0.55]);
    expect(kp[3]).toEqual([0.4, 0.71]);
    expect(kp[4]).toEqual([0.6, 0.7]);
    expect(faceKeypoints(lm.slice(0, 100))).toBeNull();
  });

  it('матрица эмбеддера переводит точки кадра в шаблон нужного размера входа', () => {
    const [w, h] = [640, 480];
    const kp = FACE_TEMPLATE_112.map(([x, y]) => [(x * 2 + 150) / w, (y * 2 + 60) / h] as [number, number]);
    const m = alignmentMatrix(kp, w, h, 112);
    kp.forEach(([x, y], i) => {
      const [u, v] = applyTransform(m, [x * w, y * h]);
      expect(u).toBeCloseTo(FACE_TEMPLATE_112[i]![0], 4);
      expect(v).toBeCloseTo(FACE_TEMPLATE_112[i]![1], 4);
    });
  });
});

describe('калиброванная сверка: confidence — вероятность «тот же человек»', () => {
  const unit = (angle: number) => new Float32Array([Math.cos(angle), Math.sin(angle)]);
  const pairWithCos = (c: number) => ({ reference: unit(0), current: unit(Math.acos(c)) });

  it('контрольные пары из стенда: тот же человек проходит, другой — нет', () => {
    const same = verifyEmbedding({ ...pairWithCos(0.82), threshold: 0.6, quality: 0.95, calibration: PLATT });
    const other = verifyEmbedding({ ...pairWithCos(0.034), threshold: 0.6, quality: 0.95, calibration: PLATT });
    expect(same.result).toBe('passed');
    expect(same.confidence).toBeGreaterThan(0.99);
    expect(other.result).toBe('failed');
    expect(other.confidence).toBeLessThan(0.01);
  });

  it('confidence всегда равна калиброванной вероятности и у отказа ниже порога', () => {
    for (let c = -0.2; c <= 1.0; c += 0.02) {
      const v = verifyEmbedding({ ...pairWithCos(c), threshold: 0.6, quality: 0.95, calibration: PLATT });
      expect(v.confidence).toBeCloseTo(matchScore(v.similarity, PLATT), 6);
      if (v.result === 'failed') expect(v.confidence).toBeLessThan(0.6);
      if (v.result === 'passed') expect(v.confidence).toBeGreaterThanOrEqual(0.6);
    }
  });

  it('порог политики 0.6 ⇔ cos ≈ 0.319 (как в отчёте калибровки)', () => {
    expect(verifyEmbedding({ ...pairWithCos(0.315), threshold: 0.6, quality: 0.95, calibration: PLATT }).result).toBe('failed');
    expect(verifyEmbedding({ ...pairWithCos(0.325), threshold: 0.6, quality: 0.95, calibration: PLATT }).result).toBe('passed');
  });

  it('калибровка читается из manifest только в корректном виде', () => {
    expect(calibrationFromManifest({ calibration: PLATT })).toEqual(PLATT);
    expect(calibrationFromManifest({ calibration: { method: 'isotonic', a: 1, b: 0 } })).toBeNull();
    expect(calibrationFromManifest({ calibration: { method: 'platt', a: 'x', b: 0 } })).toBeNull();
    expect(calibrationFromManifest(null)).toBeNull();
  });

  it('дрейф личности сравнивает с порогом калиброванную вероятность, а не сырой косинус', () => {
    const c = collector();
    const det = new IdentityDriftDetector({ emit: c.emit, consecutiveMismatches: 2 });
    // сырой косинус 0.5 ниже порога 0.6, но score(0.5) ≈ 0.998 — это тот же человек
    expect(det.observe({ similarity: 0.5, score: matchScore(0.5, PLATT), quality: 0.9, threshold: 0.6 }, 0)).toBe('match');
    det.observe({ similarity: 0.05, score: matchScore(0.05, PLATT), quality: 0.9, threshold: 0.6 }, 1000);
    expect(det.observe({ similarity: 0.04, score: matchScore(0.04, PLATT), quality: 0.9, threshold: 0.6 }, 2000)).toBe('event');
    expect(c.list.at(-1)?.confidence).toBeGreaterThan(0.99); // вероятность подмены
  });
});
