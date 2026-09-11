import { describe, expect, it } from 'vitest';
import { LivenessChallenge } from '../src/liveness';
import { cosineSimilarity, verifyEmbedding, IdentityReference } from '../src/identity';
import { IdentityDriftDetector } from '../src/detectors/identity-drift';
import { l2normalize, normalizeToChw, cropRect } from '../src/workers/embedder-task';
import { collector } from './helpers';

const pose = (yaw: number, pitch = 0) => ({ yaw, pitch, roll: 0 });

describe('LivenessChallenge', () => {
  it('turn_left: поворот на yawDeg относительно baseline → passed', () => {
    const ch = new LivenessChallenge({ kind: 'turn_left', yawDeg: 20, mirrored: true });
    let r = ch.observe({ faces: 1, blink: null, pose: pose(5), quality: 0.8 }, 0);
    r = ch.observe({ faces: 1, blink: null, pose: pose(5), quality: 0.8 }, 100);
    r = ch.observe({ faces: 1, blink: null, pose: pose(5), quality: 0.8 }, 200);
    expect(r.status).toBe('pending');
    r = ch.observe({ faces: 1, blink: null, pose: pose(-20), quality: 0.8 }, 300); // не в ту сторону при mirrored
    expect(r.status).toBe('pending');
    r = ch.observe({ faces: 1, blink: null, pose: pose(30), quality: 0.8 }, 400);
    expect(r.status).toBe('passed');
  });

  it('таймаут при плохом качестве → retry с причиной, а не failed (ТЗ §12)', () => {
    const ch = new LivenessChallenge({ kind: 'look_up', timeoutMs: 1000 });
    let r = ch.observe({ faces: 1, blink: null, pose: pose(0), quality: 0.1 }, 0);
    r = ch.observe({ faces: 0, blink: null, pose: null, quality: 0.1 }, 500);
    r = ch.observe({ faces: 0, blink: null, pose: null, quality: 0.1 }, 1100);
    expect(r.status).toBe('retry');
    expect(r.reason).toBe('no_face');
  });

  it('таймаут при хорошем качестве без выполнения → failed', () => {
    const ch = new LivenessChallenge({ kind: 'turn_right', timeoutMs: 1000 });
    let r = ch.observe({ faces: 1, blink: null, pose: pose(0), quality: 0.9 }, 0);
    for (let t = 100; t <= 1100; t += 100) r = ch.observe({ faces: 1, blink: null, pose: pose(0), quality: 0.9 }, t);
    expect(r.status).toBe('failed');
    expect(r.reason).toBe('timeout');
  });

  it('passive: естественная микродинамика → passed; статичное «фото» → failed', () => {
    const live = new LivenessChallenge({ kind: 'passive', passiveFrames: 6, passiveWindowMs: 3000 });
    let r = live.observe({ faces: 1, blink: null, pose: pose(0), quality: 0.9 }, 0);
    for (let i = 1; i < 8; i++) r = live.observe({ faces: 1, blink: null, pose: pose(Math.sin(i) * 2, Math.cos(i)), quality: 0.9 }, i * 200);
    expect(r.status).toBe('passed');
    const photo = new LivenessChallenge({ kind: 'passive', passiveFrames: 6, passiveWindowMs: 1000 });
    let p = photo.observe({ faces: 1, blink: null, pose: pose(3), quality: 0.9 }, 0);
    for (let i = 1; i < 10; i++) p = photo.observe({ faces: 1, blink: null, pose: pose(3), quality: 0.9 }, i * 200);
    expect(p.status).toBe('failed');
    expect(p.reason).toBe('no_motion');
  });
});

describe('identity', () => {
  it('cosine + verifyEmbedding: passed / failed / retry при низком качестве', () => {
    const ref = l2normalize(new Float32Array([1, 0.2, 0.1, 0]));
    const same = l2normalize(new Float32Array([0.95, 0.25, 0.1, 0.02]));
    const other = l2normalize(new Float32Array([0, 1, 0, 0]));
    expect(cosineSimilarity(ref, ref)).toBeCloseTo(1);
    expect(verifyEmbedding({ reference: ref, current: same, threshold: 0.6, quality: 0.9 }).result).toBe('passed');
    const failed = verifyEmbedding({ reference: ref, current: other, threshold: 0.6, quality: 0.9 });
    expect(failed.result).toBe('failed');
    // confidence — вероятность «тот же человек»: у отказа она обязана быть ниже порога,
    // иначе сервер, сравнивающий её с порогом, пропустил бы самозванца
    expect(failed.confidence).toBeLessThan(0.6);
    expect(verifyEmbedding({ reference: ref, current: other, threshold: 0.6, quality: 0.2 }).result).toBe('retry');
  });

  it('IdentityReference хранит эталон только в памяти и очищается', () => {
    const r = new IdentityReference();
    r.set(new Float32Array([1, 2]), 'face_embedder-1.0', 0);
    expect(r.has).toBe(true);
    r.clear();
    expect(r.has).toBe(false);
  });

  it('IdentityDriftDetector: IDENTITY_MISMATCH только после N подряд несовпадений; low quality → retry', () => {
    const c = collector();
    const d = new IdentityDriftDetector({ emit: c.emit, consecutiveMismatches: 2 });
    expect(d.observe({ similarity: 0.2, quality: 0.1, threshold: 0.6 }, 0)).toBe('retry');
    expect(d.observe({ similarity: 0.2, quality: 0.9, threshold: 0.6 }, 1000)).toBe('mismatch');
    expect(c.list).toHaveLength(0);
    expect(d.observe({ similarity: 0.3, quality: 0.9, threshold: 0.6 }, 2000)).toBe('event');
    expect(c.list[0].eventType).toBe('IDENTITY_MISMATCH');
    expect(c.list[0].phase).toBe('instant');
  });

  it('препроцессинг embedder: crop и нормализация', () => {
    const rect = cropRect({ x: 0.4, y: 0.4, width: 0.2, height: 0.2 }, 1000, 500, 0.25);
    expect(rect.sw).toBeCloseTo(300);
    expect(rect.sx).toBeCloseTo(350);
    const chw = normalizeToChw(new Uint8ClampedArray([255, 0, 127.5, 255]), 1, 127.5, 128);
    expect(chw[0]).toBeCloseTo(0.996);
    expect(chw[1]).toBeCloseTo(-0.996);
  });
});
