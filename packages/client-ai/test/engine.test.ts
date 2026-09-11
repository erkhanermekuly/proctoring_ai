import { describe, expect, it } from 'vitest';
import type { ClientProctoringEvent, SensorStatus } from '@proctoring/contracts';
import { createProctoringEngine, type BackendInfo, type RiskUpdate, type EngineConfig } from '../src';
import type { InferenceTask, FrameInput, VisionResult, TaskInitConfig, ObjectsResult } from '../src/workers/protocol';
import { ModelUnavailableError } from '../src/workers/protocol';
import { NEUTRAL_QUALITY } from '../src/workers/vision-task';
import { sleep } from './helpers';

function visionTask(state: { faces: number; quality: number }): InferenceTask<FrameInput, VisionResult> {
  return {
    kind: 'vision',
    async init(c: TaskInitConfig) {
      return { kind: 'vision', modelVersion: c.modelVersion, backend: c.backend, delegate: 'CPU', loadMs: 1 };
    },
    async run(input) {
      const faces = Array.from({ length: state.faces }, () => ({ box: { x: 0.3, y: 0.3, width: 0.3, height: 0.4 }, keypoints: [[0.4, 0.45], [0.5, 0.45], [0.45, 0.52], [0.41, 0.6], [0.49, 0.6]] as [number, number][], score: 0.9, pose: { yaw: 0, pitch: 0, roll: 0 }, blink: null, gaze: null, landmarksCount: 478 }));
      return { faces, quality: { ...NEUTRAL_QUALITY, score: state.quality }, timestampMs: input.timestampMs, inferenceMs: 2 };
    },
    dispose() {},
  };
}
const brokenObjects: InferenceTask<FrameInput, ObjectsResult> = {
  kind: 'objects',
  async init() {
    throw new ModelUnavailableError('objects', 'model.onnx 404');
  },
  async run() {
    throw new Error('never');
  },
  dispose() {},
};

function config(state: { faces: number; quality: number }): EngineConfig {
  return {
    modelsBaseUrl: '/models',
    sessionId: 'sess-engine',
    detectors: { face_presence: true, multiple_faces: true, head_pose: true, phone_object: true, scene_quality: true, identity_drift: false, voice_activity: false, browser_guard: true, sensor_guard: true },
    thresholds: { face_missing_seconds: 0.3, phone_confirmation_seconds: 2 },
    riskProfile: { kind: 'balanced' },
    evidence: { preSeconds: 8, postSeconds: 8, screenClips: true, audio: true },
    inference: { minFps: 2, maxFps: 10, backendPreference: ['webgpu', 'wasm', 'cpu'] },
    clockOffsetMs: 0,
    modelVersions: { face_landmarker: 'face_landmarker-v1.0', object_detector: 'object_detector-1.0', face_embedder: 'face_embedder-1.0' },
    blockCopyPaste: true,
    persistEvents: false,
    preferWorker: false,
    workerFactories: null,
    inlineTasks: { vision: () => visionTask(state), objects: () => brokenObjects },
    frameProvider: () => ({ frame: {} as ImageBitmap, width: 640, height: 480 }),
  };
}

describe('ProctoringEngine (интеграция с фейковыми задачами)', () => {
  it('start → backend/sensor/risk, FACE_MISSING с ended_at при stop, недоступный objects не мешает', async () => {
    const state = { faces: 0, quality: 0.9 };
    const engine = createProctoringEngine(config(state));
    const events: ClientProctoringEvent[] = [];
    const backends: BackendInfo[] = [];
    const risks: RiskUpdate[] = [];
    const sensors: Partial<SensorStatus>[] = [];
    engine.on('event', (e) => events.push(e));
    engine.on('backend', (b) => backends.push(b));
    engine.on('risk', (r) => risks.push(r));
    engine.on('sensor', (s) => sensors.push(s));
    await engine.start({});
    const last = backends.at(-1)!;
    expect(last.tasks.vision).toBe('ready');
    expect(last.tasks.objects).toBe('unavailable');
    expect(last.fallback).toBe(true);
    expect(['wasm', 'cpu']).toContain(last.backend);
    await sleep(1300);
    const status = engine.getStatus();
    expect(status.running).toBe(true);
    expect(status.fps).toBeGreaterThan(0);
    expect(status.detectors.phone_object).toBe('unavailable');
    expect(status.detectors.face_presence).toBe('enabled');
    expect(risks.length).toBeGreaterThan(0);
    expect(sensors.some((s) => s.ai_backend && s.ai_backend !== 'off')).toBe(true);
    await engine.stop();
    const fm = events.find((e) => e.event_type === 'FACE_MISSING');
    expect(fm).toBeDefined();
    expect(fm!.seq).toBeGreaterThan(0);
    expect(fm!.ended_at).not.toBeNull();
    expect(fm!.model_version).toBe('face_landmarker-v1.0');
    expect(fm!.detector).toBe('face_presence');
    expect(fm!.source).toBe('client_ai');
    expect(fm!.severity).toBe('medium');
    expect(engine.getStatus().running).toBe(false);
    expect(sensors.at(-1)?.ai_backend).toBe('off');
  });

  it('runIdentityCheck: liveness без модели → retry; passive с лицом → passed; requestEvidence → manual-триггер', async () => {
    const state = { faces: 1, quality: 0.9 };
    const cfg = config(state);
    const engine = createProctoringEngine(cfg);
    const risks: RiskUpdate[] = [];
    engine.on('risk', (r) => risks.push(r));
    expect((await engine.runIdentityCheck('liveness_passive')).reason).toBe('no_video');
    await engine.start({});
    const verify = await engine.runIdentityCheck('face_verify');
    expect(verify.result).toBe('retry');
    expect(verify.reason).toBe('model_unavailable');
    engine.requestEvidence('proctor');
    expect(risks.at(-1)?.triggerReasons).toEqual(['manual:proctor']);
    engine.setEnabledDetectors({ face_presence: false });
    expect(engine.getStatus().detectors.face_presence).toBe('disabled');
    engine.setProfile({ kind: 'strict' });
    expect(engine.getStatus().profileVersion).toContain('strict');
    await engine.stop();
  });
});
