import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientProctoringEvent } from '@proctoring/contracts';
import { createProctoringEngine, type BackendInfo, type EngineConfig, type MonitorProbes, type OpenProctorModels, type ProctoringEngine, type ScoredClass, type WarningState } from '../src';

interface Scene {
  objects: ScoredClass[];
  faceOk: boolean;
  gazeAway: boolean;
}

function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('ProctoringEngine (логика OpenProctorAI, фейковые модели и пробы)', () => {
  let scene: Scene;
  let engine: ProctoringEngine;
  let events: ClientProctoringEvent[];
  let warnings: WarningState[];
  let backends: BackendInfo[];

  const probes: MonitorProbes<string> = {
    objectsFromVideo: async () => scene.objects,
    objectsFromSnapshot: async () => [],
    snapshot: async () => 'snap',
    verifyFace: async () => (scene.faceOk ? { verified: true, code: 'ok' } : { verified: false, code: 'no_face' }),
    multipleFaces: async () => false,
    gazeAway: async () => ({ away: scene.gazeAway, code: 'gaze_away', headOffset: 0.3, eyeOffset: 0.02 }),
  };
  const models: OpenProctorModels = {
    faceReady: true,
    objectsReady: true,
    backend: 'webgl',
    detectSingleFace: async () => null,
    countFaces: async () => 1,
    detectObjects: async () => [],
  };

  const make = (over: Partial<EngineConfig> = {}): ProctoringEngine => {
    const e = createProctoringEngine({
      modelsBaseUrl: '/models',
      sessionId: 'sess-1',
      detectors: {},
      sensitivity: { gaze_sensitivity: 100, tab_switch_sensitivity: 70 },
      clockOffsetMs: 0,
      modelVersions: { face_api: 'face_api-0.22.2', coco_ssd: 'coco_ssd-mobilenet_v2-2.2.2' },
      persistEvents: false,
      models,
      probes,
      ...over,
    });
    e.on('event', (ev) => events.push(ev));
    e.on('warning', (w) => warnings.push(w));
    e.on('backend', (b) => backends.push(b));
    return e;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-09-11T10:00:00Z'));
    scene = { objects: [], faceOk: true, gazeAway: false };
    events = [];
    warnings = [];
    backends = [];
    setVisibility('visible');
  });
  afterEach(async () => {
    await engine?.stop();
    vi.useRealTimers();
  });

  it('нарушение → мгновенное событие каталога с op_type/op_severity и model_version модели', async () => {
    engine = make();
    await engine.start({});
    scene.gazeAway = true;
    await vi.advanceTimersByTimeAsync(1000);
    const gaze = events.find((e) => e.event_type === 'GAZE_AWAY');
    expect(gaze).toBeDefined();
    expect(gaze!).toMatchObject({ detector: 'gaze_proxy', model_version: 'face_api-0.22.2', confidence: 0.6, severity: 'low', source: 'client_ai' });
    expect(gaze!.payload).toMatchObject({ op_type: 'gaze_away', op_severity: 1, phase: 'instant', head_offset: 0.3 });
    expect(gaze!.started_at).toBe(gaze!.ended_at);
    expect(gaze!.seq).toBeGreaterThan(0);
    expect(warnings.at(-1)).toMatchObject({ active: true, code: 'gaze_away' });
    expect(backends.at(-1)).toMatchObject({ backend: 'webgl', fallback: false, models: { face_api: 'disabled', coco_ssd: 'disabled' } });
  });

  it('телефон → PHONE_DETECTED от coco_ssd с классом в details', async () => {
    engine = make();
    await engine.start({});
    scene.objects = [{ class: 'cell phone', score: 0.61 }];
    await vi.advanceTimersByTimeAsync(3000);
    const phone = events.find((e) => e.event_type === 'PHONE_DETECTED');
    expect(phone).toMatchObject({ detector: 'phone_object', model_version: 'coco_ssd-mobilenet_v2-2.2.2', confidence: 0.61, severity: 'high' });
    expect(phone!.payload).toMatchObject({ op_type: 'phone_detected', op_severity: 4, details: 'cell phone' });
  });

  it('вне мониторинга (шаг идентификации) события не ставятся в очередь; setMonitoring(true) включает', async () => {
    engine = make({ monitoring: false });
    await engine.start({});
    scene.gazeAway = true;
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(3000);
    setVisibility('visible');
    expect(events).toEqual([]);
    expect(engine.getStatus().monitoring).toBe(false);
    engine.setMonitoring(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.map((e) => e.event_type)).toContain('GAZE_AWAY');
    engine.setMonitoring(false);
    expect(warnings.at(-1)?.active).toBe(false);
  });

  it('вкладка: TAB_HIDDEN засчитывается как tab_switch вне дебаунса, повтор внутри дебаунса отбрасывается', async () => {
    engine = make();
    await engine.start({});
    setVisibility('hidden');
    expect(warnings.at(-1)).toMatchObject({ code: 'tab_switch' });
    await vi.advanceTimersByTimeAsync(500);
    setVisibility('visible');
    // повтор через 0.5 с — внутри tabSwitchDebounceMs (1620 мс при 70)
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(300);
    setVisibility('visible');
    const tabs = events.filter((e) => e.event_type === 'TAB_HIDDEN');
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.payload).toMatchObject({ op_type: 'tab_switch', op_severity: 2, details: 'tab_hidden' });
    expect(tabs[0]!.confidence).toBe(0.95);
    await vi.advanceTimersByTimeAsync(2000);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(100);
    setVisibility('visible');
    expect(events.filter((e) => e.event_type === 'TAB_HIDDEN')).toHaveLength(2);
  });

  it('детекторы политики: phone_object выключен — предметы не проверяются', async () => {
    engine = make({ detectors: { phone_object: false } });
    await engine.start({});
    scene.objects = [{ class: 'cell phone', score: 0.9 }];
    await vi.advanceTimersByTimeAsync(5000);
    expect(events.some((e) => e.event_type === 'PHONE_DETECTED')).toBe(false);
    expect(engine.getStatus().detectors.phone_object).toBe('disabled');
  });

  it('идентификация без видео — retry; статус, evidence по запросу и остановка', async () => {
    engine = make();
    await engine.start({});
    const r = await engine.runIdentityCheck('face_verify');
    expect(r).toMatchObject({ result: 'retry', reason: 'no_video', model_version: 'face_api-0.22.2' });
    const st = engine.getStatus();
    expect(st).toMatchObject({ running: true, monitoring: true, backend: 'webgl', identityReference: false });
    expect(st.sensitivity.gazeSensitivity).toBe(100);
    expect(st.thresholds?.tabSwitchDebounceMs).toBe(1620);
    expect(() => engine.requestEvidence('proctor_request')).not.toThrow();
    await engine.stop();
    expect(engine.isRunning).toBe(false);
  });
});
