import { describe, expect, it } from 'vitest';
import { runSystemCheck, parseBrowser, cpuBench } from '../src/system-check';
import { FakeTrack, fakeStream } from './helpers';

describe('parseBrowser', () => {
  it('Chrome/Edge — ok, Firefox — warning, Safari — не поддерживается', () => {
    expect(parseBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36')).toMatchObject({ name: 'chrome', ok: true });
    expect(parseBrowser('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36 Edg/128.0.0.0')).toMatchObject({ name: 'edge', ok: true });
    expect(parseBrowser('Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0')).toMatchObject({ name: 'firefox', ok: true, warning: 'firefox_compatibility' });
    expect(parseBrowser('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15')).toMatchObject({ name: 'safari', ok: false });
    expect(parseBrowser('Mozilla/5.0 (Linux; Android 14) Chrome/128.0.0.0 Mobile Safari/537.36').ok).toBe(false);
  });
});

describe('runSystemCheck', () => {
  it('собирает результат в формате SystemCheckIn с моками медиа/сети', async () => {
    const tracks = [new FakeTrack('video', 'Integrated Camera'), new FakeTrack('audio', 'Mic')];
    const stopped: string[] = [];
    for (const t of tracks) t.stop = () => stopped.push(t.label);
    const nav = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
      onLine: true,
      language: 'ru',
      languages: ['ru', 'kk'],
      hardwareConcurrency: 8,
      platform: 'Win32',
      mediaDevices: { getUserMedia: async () => fakeStream(tracks), getDisplayMedia: async () => fakeStream([]) },
    } as unknown as Navigator;
    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = { isTypeSupported: (m: string) => m.includes('vp9') };
    try {
      const r = await runSystemCheck({ navigator: nav, window: window, ping: async () => 42, sampleMs: 50 });
      expect(r.camera).toMatchObject({ ok: true, width: 1280, height: 720, label: 'Integrated Camera' });
      expect(r.mic.ok).toBe(true);
      expect(stopped.sort()).toEqual(['Integrated Camera', 'Mic']);
      expect(r.browser).toMatchObject({ name: 'chrome', media_recorder: true, h264: false });
      expect(r.screen.displayMediaSupported).toBe(true);
      expect(r.network).toMatchObject({ ok: true, rtt_ms: 42, online: true });
      expect(r.performance.bench_ms).toBeGreaterThanOrEqual(0);
      expect(['wasm', 'cpu']).toContain(r.ai_backend);
      expect(r.ai_fallback).toBe(true);
      expect(typeof r.passed).toBe('boolean');
      expect(r.client_info).toMatchObject({ language: 'ru', hardware_concurrency: 8 });
      expect(Object.keys(r)).toEqual(expect.arrayContaining(['camera', 'mic', 'browser', 'screen', 'network', 'performance', 'ai_backend', 'ai_fallback', 'passed', 'client_info']));
    } finally {
      delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    }
  });

  it('requestMedia=false и отказ в доступе к камере', async () => {
    const r = await runSystemCheck({ navigator: { userAgent: '', onLine: false, mediaDevices: { getUserMedia: async () => undefined } } as unknown as Navigator, window: null, requestMedia: false, sampleMs: 10 });
    expect(r.camera.skipped).toBe(true);
    expect(r.network.online).toBe(false);
    expect(r.passed).toBe(false);
    const denied = { userAgent: '', onLine: true, mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); } } } as unknown as Navigator;
    const r2 = await runSystemCheck({ navigator: denied, window: null, sampleMs: 10 });
    expect(r2.camera.error).toBe('NotAllowedError');
    expect(cpuBench(1000)).toBeGreaterThanOrEqual(0);
  });
});
