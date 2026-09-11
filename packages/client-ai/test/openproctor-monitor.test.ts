import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SENSITIVITY, OpenProctorMonitor, type MonitorProbes, type MonitorToggles, type ScoredClass, type Violation, type WarningState, type FaceVerifyCode } from '../src';

/** Сцена перед камерой, которую «видят» фейковые пробы. */
interface Scene {
  objects: ScoredClass[];
  face: FaceVerifyCode;
  faces: number;
  gazeAway: boolean;
  snapshotFails: boolean;
}

const ALL: MonitorToggles = { objects: true, multipleFaces: true, faceMissing: true, faceSubstitution: true, gaze: true };

describe('OpenProctorMonitor (порт цикла проверки StudentDashboard.tsx)', () => {
  let now: number;
  let scene: Scene;
  let violations: Violation[];
  let warnings: WarningState[];
  let calls: string[];
  let monitor: OpenProctorMonitor<string>;

  const probes: MonitorProbes<string> = {
    objectsFromVideo: async () => {
      calls.push('objects');
      return scene.objects;
    },
    objectsFromSnapshot: async () => {
      calls.push('objects_snapshot');
      return [];
    },
    snapshot: async () => {
      calls.push('snapshot');
      if (scene.snapshotFails) throw new Error('Camera не доступна');
      return 'snap';
    },
    verifyFace: async () => ({ verified: scene.face === 'ok', code: scene.face, distance: scene.face === 'face_mismatch' ? 0.71 : 0.3 }),
    multipleFaces: async () => scene.faces > 1,
    gazeAway: async () => ({ away: scene.gazeAway, code: 'gaze_away', headOffset: 0.3, eyeOffset: 0.05 }),
  };

  const make = (toggles: Partial<MonitorToggles> = {}): OpenProctorMonitor<string> =>
    new OpenProctorMonitor({ probes, sensitivity: DEFAULT_SENSITIVITY, toggles: { ...ALL, ...toggles }, now: () => now, onViolation: (v) => violations.push(v), onWarning: (w) => warnings.push(w), intervalMs: 1_000_000 });

  /** Сдвиг часов и одна проверка цикла. */
  const step = async (ms = 1000): Promise<void> => {
    now += ms;
    await monitor.check();
  };
  const last = (): WarningState => warnings[warnings.length - 1]!;
  const types = (): string[] => violations.map((v) => v.type);

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    now = 1_000_000;
    scene = { objects: [], face: 'ok', faces: 1, gazeAway: false, snapshotFails: false };
    violations = [];
    warnings = [];
    calls = [];
    monitor = make();
    monitor.start();
    await new Promise((r) => setTimeout(r, 0)); // первая проверка start() завершилась
  });
  afterEach(() => {
    monitor.stop();
    vi.useRealTimers();
  });

  it('чистый кадр: предметы раз в 2 с, снимок, без нарушений и предупреждений', async () => {
    calls = [];
    await step(1000);
    expect(calls).toEqual(['snapshot']);
    await step(1500);
    // с видео пусто → повтор по снимку; снимок переиспользуется проверкой лица
    expect(calls).toEqual(['snapshot', 'objects', 'snapshot', 'objects_snapshot']);
    expect(violations).toEqual([]);
    expect(warnings.every((w) => !w.active)).toBe(true);
  });

  it('телефон ≥ порога срабатывания: нарушение, предупреждение 5.5 с, дебаунс objectViolationDebounceMs', async () => {
    scene.objects = [{ class: 'cell phone', score: 0.42 }];
    await step(2100);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ type: 'phone_detected', confidence: 0.42, details: 'cell phone' });
    expect(last()).toMatchObject({ active: true, code: 'phone', message: 'Обнаружен телефон (запрещённый предмет)', hints: ['cell phone 42%'] });
    expect(last().holdUntil).toBe(now + 5500);
    // objectViolationDebounceMs при 60 = 14000 − 9000·0.6 = 8600
    for (let i = 0; i < 4; i++) await step(2100);
    expect(violations).toHaveLength(1);
    await step(2100);
    expect(types()).toEqual(['phone_detected', 'phone_detected']);
  });

  it('книга → object_detected; клавиатура/пульт — как телефон (typeMap OpenProctorAI)', async () => {
    scene.objects = [{ class: 'book', score: 0.5 }];
    await step(2100);
    // книга ещё в окне 6.5 с: верх списка — предмет с большим score
    scene.objects = [{ class: 'keyboard', score: 0.6 }];
    await step(2100);
    expect(violations.map((v) => [v.type, v.details])).toEqual([
      ['object_detected', 'book'],
      ['phone_detected', 'keyboard'],
    ]);
  });

  it('первые 5 с — grace: пропажа лица не засчитывается', async () => {
    scene.face = 'no_face';
    await step(1000);
    await step(1000);
    expect(violations).toEqual([]);
    await step(3500);
    expect(types()).toEqual(['face_missing']);
    expect(violations[0]!.confidence).toBe(0.5);
    expect(last()).toMatchObject({ code: 'no_face', message: 'Лицо не обнаружено' });
  });

  it('пропажа лица: дебаунс 10 с; подмена лица → face_substitution 0.8', async () => {
    now += 6000;
    scene.face = 'no_face';
    await step(1000);
    for (let i = 0; i < 9; i++) await step(1000);
    expect(types()).toEqual(['face_missing']);
    await step(1500);
    scene.face = 'face_mismatch';
    await step(10_100);
    expect(types()).toEqual(['face_missing', 'face_missing', 'face_substitution']);
    expect(violations[2]).toMatchObject({ confidence: 0.8, payload: { distance: 0.71 } });
  });

  it('лицо пропало сразу после телефона → нарушение «телефон», затем приоритет телефона глушит face_missing', async () => {
    now += 6000;
    scene.objects = [{ class: 'cell phone', score: 0.08 }]; // выше наблюдения, ниже срабатывания
    await step(2100);
    expect(violations).toEqual([]);
    scene.objects = [];
    scene.face = 'no_face';
    await step(1000);
    expect(violations[0]).toMatchObject({ type: 'phone_detected', details: 'cell phone', payload: { face_lost_after_object: true } });
    expect(last().code).toBe('phone');
    // ≤ 8 с после наблюдения — снова ветка телефона (под дебаунсом), face_missing не пишется
    await step(1000);
    await step(1000);
    expect(types()).toEqual(['phone_detected']);
    // телефон давно не виден и приоритет (7 с) истёк → face_missing
    await step(9000);
    expect(types()).toEqual(['phone_detected', 'face_missing']);
  });

  it('несколько лиц: 0.95, предупреждение 3.5 с, дебаунс multipleFacesViolationDebounceMs (при 65 ≈ 3750 мс)', async () => {
    scene.faces = 2;
    await step(1000);
    expect(violations[0]).toMatchObject({ type: 'multiple_faces', confidence: 0.95 });
    expect(last()).toMatchObject({ code: 'multiple_faces', holdUntil: now + 3500 });
    await step(1000);
    await step(1000);
    expect(violations).toHaveLength(1);
    await step(2000);
    expect(violations).toHaveLength(2);
  });

  it('отведение взгляда: 0.6, предупреждение 2.5 с; предупреждение снимается после удержания', async () => {
    scene.gazeAway = true;
    await step(1000);
    expect(violations[0]).toMatchObject({ type: 'gaze_away', confidence: 0.6, payload: { head_offset: 0.3, eye_offset: 0.05 } });
    expect(last()).toMatchObject({ active: true, code: 'gaze_away', message: 'Отведение взгляда в сторону' });
    scene.gazeAway = false;
    await step(1000);
    expect(last().active).toBe(true);
    await step(2000);
    expect(last().active).toBe(false);
  });

  it('ошибка снимка → «Не удалось проверить лицо»', async () => {
    scene.snapshotFails = true;
    await step(1000);
    expect(last()).toMatchObject({ active: true, code: 'face_check_failed', message: 'Не удалось проверить лицо' });
    expect(violations).toEqual([]);
  });

  it('детекторы политики выключают ветки (accommodations)', async () => {
    monitor.setToggles({ gaze: false, objects: false });
    scene.gazeAway = true;
    scene.objects = [{ class: 'cell phone', score: 0.9 }];
    await step(2100);
    await step(1000);
    expect(violations).toEqual([]);
    monitor.setToggles({ faceMissing: false });
    now += 6000;
    scene.face = 'no_face';
    await step(1000);
    expect(violations).toEqual([]);
    expect(last().code).toBe('no_face');
  });

  it('вкладка и шум: дебаунсы tabSwitchDebounceMs и audioViolationDebounceMs', () => {
    expect(monitor.reportTabSwitch('tab_hidden')).toBe(true);
    expect(last()).toMatchObject({ code: 'tab_switch', message: '⚠️ Переключение вкладки / потеря фокуса зафиксированы', holdUntil: now + 4500 });
    now += 1000;
    expect(monitor.reportTabSwitch('window_blur')).toBe(false);
    now += 700; // 1620 мс при 70
    expect(monitor.reportTabSwitch('window_blur')).toBe(true);
    expect(monitor.reportNoise(0.05)).toBe(true);
    expect(violations.at(-1)).toMatchObject({ type: 'voice_detected', confidence: 0.7 });
    now += 6000;
    expect(monitor.reportNoise(0.05)).toBe(false); // при 55: 10000 − 7000·0.55 = 6150
    now += 200;
    expect(monitor.reportNoise(0.05)).toBe(true);
  });

  it('stop() снимает предупреждение и больше не проверяет', async () => {
    scene.gazeAway = true;
    await step(1000);
    monitor.stop();
    expect(last().active).toBe(false);
    const n = violations.length;
    await step(20_000);
    expect(violations).toHaveLength(n);
  });
});
