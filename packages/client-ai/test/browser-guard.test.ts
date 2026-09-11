import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserGuard } from '../src/browser-guard';
import type { DetectorEmission } from '../src/detectors/types';
import type { SensorPatch } from '../src/sensor-status';
import { FakeTrack, fakeStream } from './helpers';

function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}
function setFullscreen(el: Element | null): void {
  Object.defineProperty(document, 'fullscreenElement', { value: el, configurable: true });
  document.dispatchEvent(new Event('fullscreenchange'));
}

describe('BrowserGuard (ТЗ §14)', () => {
  let now = 1_000_000;
  let emissions: DetectorEmission[];
  let sensors: SensorPatch[];
  let guard: BrowserGuard;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000_000;
    emissions = [];
    sensors = [];
    setVisibility('visible');
    Object.defineProperty(document, 'fullscreenElement', { value: null, configurable: true });
    guard = new BrowserGuard({ emit: (e) => emissions.push(e), now: () => now, onSensor: (p) => sensors.push(p), blockCopyPaste: true, requireFullscreen: true, mediaDevices: null });
    guard.start();
  });
  afterEach(() => {
    guard.stop();
    vi.useRealTimers();
  });

  const of = (type: string, phase: string): DetectorEmission | undefined => emissions.find((e) => e.eventType === type && e.phase === phase);

  it('TAB_HIDDEN: открывается при hidden и закрывается при visible с точными метками', () => {
    setVisibility('hidden');
    expect(of('TAB_HIDDEN', 'open')?.startedAtMs).toBe(now);
    now += 4000;
    setVisibility('visible');
    const close = of('TAB_HIDDEN', 'close');
    expect(close?.endedAtMs).toBe(now);
    expect(close?.payload.duration_ms).toBe(4000);
    expect(close?.detector).toBe('browser_guard');
  });

  it('WINDOW_BLUR: debounce, не дублирует смену вкладки', () => {
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(300);
    expect(of('WINDOW_BLUR', 'open')).toBeDefined();
    now += 1000;
    window.dispatchEvent(new Event('focus'));
    expect(of('WINDOW_BLUR', 'close')?.endedAtMs).toBe(now);
    emissions = [];
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    vi.advanceTimersByTime(300);
    expect(of('WINDOW_BLUR', 'open')).toBeUndefined();
    expect(of('TAB_HIDDEN', 'open')).toBeDefined();
  });

  it('FULLSCREEN_EXIT после выхода из fullscreen; sensor fullscreen lost/ok', () => {
    setFullscreen(document.documentElement);
    expect(of('FULLSCREEN_EXIT', 'open')).toBeUndefined();
    now += 500;
    setFullscreen(null);
    expect(of('FULLSCREEN_EXIT', 'open')?.startedAtMs).toBe(now);
    expect(sensors.at(-1)).toEqual({ fullscreen: 'lost' });
    now += 500;
    setFullscreen(document.documentElement);
    expect(of('FULLSCREEN_EXIT', 'close')).toBeDefined();
    expect(sensors.at(-1)).toEqual({ fullscreen: 'ok' });
  });

  it('COPY_PASTE блокируется (preventDefault) и фиксируется как мгновенное событие', () => {
    const ev = new Event('copy', { cancelable: true });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    const e = of('COPY_PASTE', 'instant');
    expect(e?.payload).toEqual({ action: 'copy', blocked: true });
    document.dispatchEvent(new Event('paste', { cancelable: true }));
    expect(guard.copyPasteEvents).toBe(2);
  });

  it('NETWORK_LOST: offline/online и reportNetwork; технический эпизод', () => {
    window.dispatchEvent(new Event('offline'));
    expect(of('NETWORK_LOST', 'open')?.detector).toBe('sensor_guard');
    expect(sensors.at(-1)).toEqual({ network: 'lost' });
    now += 3000;
    window.dispatchEvent(new Event('online'));
    expect(of('NETWORK_LOST', 'close')?.endedAtMs).toBe(now);
    emissions = [];
    guard.reportNetwork(true);
    expect(of('NETWORK_LOST', 'open')?.payload.source).toBe('app');
    guard.reportNetwork(false);
    expect(of('NETWORK_LOST', 'close')).toBeDefined();
  });

  it('SCREEN_SHARE_STOP (пользователь) vs SCREEN_TRACK_ENDED (техническая причина)', () => {
    const t1 = new FakeTrack('video', 'screen');
    guard.attachScreen(fakeStream([t1]));
    t1.end();
    expect(of('SCREEN_SHARE_STOP', 'instant')?.payload.reason).toBe('user_stop');
    expect(sensors.at(-1)).toEqual({ screen_share: 'lost' });
    const t2 = new FakeTrack('video', 'screen');
    guard.attachScreen(fakeStream([t2]));
    window.dispatchEvent(new Event('pagehide'));
    now += 500;
    t2.end();
    expect(of('SCREEN_TRACK_ENDED', 'instant')).toBeDefined();
    const t3 = new FakeTrack('video', 'screen');
    guard.attachScreen(fakeStream([t3]));
    emissions = [];
    guard.detachScreen();
    t3.end();
    expect(emissions).toHaveLength(0);
  });

  it('CAMERA_LOST / MIC_LOST по ended и длительному mute', () => {
    const cam = new FakeTrack('video', 'cam');
    const mic = new FakeTrack('audio', 'mic');
    guard.attachVideo(fakeStream([cam]));
    guard.attachAudio(fakeStream([mic]));
    cam.end();
    expect(of('CAMERA_LOST', 'open')?.payload.reason).toBe('track_ended');
    expect(sensors.some((s) => s.camera === 'lost')).toBe(true);
    mic.muted = true;
    mic.dispatchEvent(new Event('mute'));
    expect(sensors.at(-1)).toEqual({ mic: 'degraded' });
    vi.advanceTimersByTime(3500);
    expect(of('MIC_LOST', 'open')?.payload.reason).toBe('track_muted');
    mic.muted = false;
    mic.dispatchEvent(new Event('unmute'));
    expect(of('MIC_LOST', 'close')).toBeDefined();
    const cam2 = new FakeTrack('video', 'cam2');
    guard.attachVideo(fakeStream([cam2]));
    expect(of('CAMERA_LOST', 'close')?.payload.reason).toBe('track_restored');
  });
});
