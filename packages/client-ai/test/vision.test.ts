import { describe, expect, it } from 'vitest';
import { poseFromMatrix, matrixFromPose } from '../src/vision/pose';
import { blinkFromBlendshapes } from '../src/vision/blink';
import { facesFromResult, faceBoxFromLandmarks, FaceLandmarkerTask } from '../src/workers/vision-task';
import { LivenessChallenge } from '../src/liveness';
import { ModelUnavailableError } from '../src/workers/protocol';

describe('pose', () => {
  it('poseFromMatrix обращает matrixFromPose', () => {
    const p = poseFromMatrix(matrixFromPose({ yaw: 25, pitch: -10, roll: 5 }))!;
    expect(p.yaw).toBeCloseTo(25, 3);
    expect(p.pitch).toBeCloseTo(-10, 3);
    expect(p.roll).toBeCloseTo(5, 3);
  });
});

describe('blink', () => {
  it('последовательность blendshapes: открыто → закрыто → открыто = моргание (liveness blink)', () => {
    const bs = (v: number) => [
      { categoryName: 'eyeBlinkLeft', score: v },
      { categoryName: 'eyeBlinkRight', score: v },
    ];
    expect(blinkFromBlendshapes(bs(0.8)).closed).toBe(true);
    expect(blinkFromBlendshapes(bs(0.1)).closed).toBe(false);
    const ch = new LivenessChallenge({ kind: 'blink', timeoutMs: 5000 });
    const seq = [0.05, 0.1, 0.4, 0.85, 0.9, 0.5, 0.15, 0.05];
    let last = ch.observe({ faces: 1, blink: blinkFromBlendshapes(bs(seq[0])), pose: null, quality: 0.9 }, 0);
    for (let i = 1; i < seq.length; i++) last = ch.observe({ faces: 1, blink: blinkFromBlendshapes(bs(seq[i])), pose: null, quality: 0.9 }, i * 100);
    expect(last.status).toBe('passed');
    expect(last.confidence).toBeGreaterThan(0.6);
  });
});

describe('facesFromResult', () => {
  it('строит bbox, pose, blink из результата FaceLandmarker', () => {
    const lm = Array.from({ length: 478 }, (_, i) => ({ x: 0.3 + (i % 97) * 0.002, y: 0.2 + (i % 89) * 0.003, z: 0 }));
    const faces = facesFromResult({
      faceLandmarks: [lm],
      faceBlendshapes: [{ categories: [{ categoryName: 'eyeBlinkLeft', score: 0.7 }, { categoryName: 'eyeBlinkRight', score: 0.6 }] }],
      facialTransformationMatrixes: [{ data: Array.from(matrixFromPose({ yaw: 10, pitch: 0, roll: 0 })) }],
    });
    expect(faces).toHaveLength(1);
    expect(faces[0].pose?.yaw).toBeCloseTo(10, 3);
    expect(faces[0].blink?.closed).toBe(true);
    expect(faces[0].gaze?.valid).toBe(true);
    const box = faceBoxFromLandmarks(lm);
    expect(box.x).toBeCloseTo(0.3);
    expect(box.width).toBeCloseTo(0.192);
  });

  it('FaceLandmarkerTask: ошибка загрузки модели → ModelUnavailableError (GPU→CPU retry)', async () => {
    const attempts: string[] = [];
    const task = new FaceLandmarkerTask({
      loader: async (_cfg, delegate) => {
        attempts.push(delegate);
        throw new Error('404 model');
      },
    });
    await expect(task.init({ kind: 'vision', modelsBaseUrl: '/models', modelVersion: 'v', backend: 'webgpu' })).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(attempts).toEqual(['GPU', 'CPU']);
  });

  it('FaceLandmarkerTask: run с мок-моделью считает quality по ImageData', async () => {
    const lm = Array.from({ length: 478 }, (_, i) => ({ x: 0.4 + (i % 10) * 0.01, y: 0.4 + (i % 7) * 0.01, z: 0 }));
    const task = new FaceLandmarkerTask({ loader: async () => ({ detectForVideo: () => ({ faceLandmarks: [lm] }), close: () => undefined }) });
    const info = await task.init({ kind: 'vision', modelsBaseUrl: '/models', modelVersion: 'face_landmarker-v1.0', backend: 'wasm' });
    expect(info.delegate).toBe('CPU');
    const w = 64;
    const h = 48;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i += 4) {
      const v = ((i / 4) % w) * 3;
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
    const frame = { data, width: w, height: h, colorSpace: 'srgb' } as unknown as ImageData;
    const r = await task.run({ frame, timestampMs: 10, width: w, height: h });
    expect(r.faces).toHaveLength(1);
    expect(r.quality.score).toBeGreaterThan(0);
    const r2 = await task.run({ frame, timestampMs: 5, width: w, height: h });
    expect(r2.timestampMs).toBe(5);
  });
});
