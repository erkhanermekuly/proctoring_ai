import { describe, expect, it } from 'vitest';
import { AdaptiveFpsController } from '../src/fps';
import { selectBackend, probeCapabilities } from '../src/backend';
import { SensorAggregator } from '../src/sensor-status';

describe('AdaptiveFpsController', () => {
  it('снижает FPS при перегрузке и повышает при запасе, в пределах 2–10', () => {
    const c = new AdaptiveFpsController({ minFps: 2, maxFps: 10, initialFps: 5 });
    expect(c.fps).toBe(5);
    for (let i = 0; i < 8; i++) c.reportLatency(400);
    expect(c.fps).toBeLessThan(5);
    expect(c.fps).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < 40; i++) c.reportDrop();
    expect(c.fps).toBe(2);
    for (let i = 0; i < 200; i++) c.reportLatency(5);
    expect(c.fps).toBe(10);
    c.setCeiling(4);
    expect(c.fps).toBe(4);
  });
});

describe('selectBackend (ADR-004)', () => {
  it('WebGPU при наличии адаптера, иначе WASM с fallback, иначе CPU', async () => {
    const withGpu = { navigator: { gpu: { requestAdapter: async () => ({ info: { vendor: 'test', architecture: 'gpu' } }) }, hardwareConcurrency: 8 }, WebAssembly, crossOriginIsolated: false };
    const a = await selectBackend(['webgpu', 'wasm', 'cpu'], withGpu);
    expect(a.backend).toBe('webgpu');
    expect(a.fallback).toBe(false);
    expect(a.capabilities.gpuAdapter).toBe('test/gpu');
    const noGpu = { navigator: { gpu: { requestAdapter: async () => null } }, WebAssembly };
    const b = await selectBackend(['webgpu', 'wasm', 'cpu'], noGpu);
    expect(b.backend).toBe('wasm');
    expect(b.fallback).toBe(true);
    const c = await selectBackend(['webgpu', 'wasm', 'cpu'], {});
    expect(c.backend).toBe('cpu');
    const caps = await probeCapabilities({ WebAssembly });
    expect(caps.wasm).toBe(true);
  });
});

describe('SensorAggregator (троттлинг 5 с)', () => {
  it('эмитит сразу, затем не чаще throttle и только при изменении', () => {
    let now = 0;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const emitted: string[] = [];
    const agg = new SensorAggregator({
      throttleMs: 5000,
      emit: (s) => emitted.push(`${s.camera}/${s.network}/${s.ai_fps}`),
      now: () => now,
      setTimer: (fn, ms) => timers.push({ fn, at: now + ms }),
      clearTimer: () => timers.splice(0),
    });
    agg.update({ camera: 'ok' });
    expect(emitted).toEqual(['ok/unknown/0']);
    now = 1000;
    agg.update({ network: 'lost' });
    agg.update({ ai_fps: 4.44 });
    expect(emitted).toHaveLength(1);
    expect(timers).toHaveLength(1);
    now = 5000;
    timers[0].fn();
    expect(emitted).toEqual(['ok/unknown/0', 'ok/lost/4.4']);
    now = 11000;
    agg.update({ ai_fps: 4.44 });
    expect(emitted).toHaveLength(2);
    expect(agg.current.quality).toEqual({ lighting: 0, blur: 0, fps: 0 });
  });
});
