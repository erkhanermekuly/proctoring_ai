import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TaskClient, inlineWorker, WorkerPool, workerSupported } from '../src/workers/pool';
import { ModelUnavailableError, type InferenceTask, type TaskInitConfig, type VisionResult, type FrameInput } from '../src/workers/protocol';
import { NEUTRAL_QUALITY } from '../src/workers/vision-task';

function fakeVision(fail = false): InferenceTask<FrameInput, VisionResult> {
  return {
    kind: 'vision',
    async init(config: TaskInitConfig) {
      if (fail) throw new ModelUnavailableError('vision', 'no model');
      return { kind: 'vision', modelVersion: config.modelVersion, backend: config.backend, delegate: 'CPU', loadMs: 1 };
    },
    async run(input) {
      return { faces: [], quality: NEUTRAL_QUALITY, timestampMs: input.timestampMs, inferenceMs: 1 };
    },
    dispose() {},
  };
}

const cfg: TaskInitConfig = { kind: 'vision', modelsBaseUrl: '/models', modelVersion: 'face_landmarker-v1.0', backend: 'wasm' };

describe('TaskClient', () => {
  const g = globalThis as Record<string, unknown>;
  beforeEach(() => {
    g.Worker = class {};
    g.OffscreenCanvas = class {};
    g.createImageBitmap = async () => ({});
  });
  afterEach(() => {
    delete g.Worker;
    delete g.OffscreenCanvas;
    delete g.createImageBitmap;
  });

  it('worker-режим через протокол сообщений: init → ready, run → result', async () => {
    expect(workerSupported()).toBe(true);
    const client = new TaskClient({ kind: 'vision', createWorker: () => inlineWorker(fakeVision()), createInline: () => fakeVision() });
    const info = await client.init(cfg);
    expect(client.mode).toBe('worker');
    expect(info?.modelVersion).toBe('face_landmarker-v1.0');
    const r = (await client.run({ frame: {} as ImageBitmap, timestampMs: 7, width: 1, height: 1 })) as VisionResult;
    expect(r.timestampMs).toBe(7);
    client.dispose();
    expect(client.state).toBe('disposed');
  });

  it('недоступная модель → state=unavailable, движок продолжает без задачи', async () => {
    const client = new TaskClient({ kind: 'vision', createWorker: () => inlineWorker(fakeVision(true)), createInline: () => fakeVision(true) });
    expect(await client.init(cfg)).toBeNull();
    expect(client.state).toBe('unavailable');
    expect(client.lastError).toContain('no model');
    await expect(client.run({ frame: {} as ImageBitmap, timestampMs: 1, width: 1, height: 1 })).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  it('воркер не поднял модель → та же задача пробуется в основном потоке', async () => {
    // MediaPipe в module-воркере падает на «ModuleFactory not set», а инлайном грузится нормально
    const client = new TaskClient({ kind: 'vision', createWorker: () => inlineWorker(fakeVision(true)), createInline: () => fakeVision() });
    const info = await client.init(cfg);
    expect(info?.modelVersion).toBe('face_landmarker-v1.0');
    expect(client.mode).toBe('inline');
    expect(client.state).toBe('ready');
    const r = (await client.run({ frame: {} as ImageBitmap, timestampMs: 3, width: 1, height: 1 })) as VisionResult;
    expect(r.timestampMs).toBe(3);
  });

  it('inline fallback без Worker', async () => {
    delete g.Worker;
    const pool = new WorkerPool({ factories: null, inlineTasks: { vision: () => fakeVision() } });
    await pool.vision.init(cfg);
    expect(pool.vision.mode).toBe('inline');
    expect(pool.states().vision).toBe('ready');
    expect(pool.states().objects).toBe('idle');
    pool.dispose();
  });
});
