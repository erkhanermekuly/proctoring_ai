import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SENSITIVITY, ObjectsWorkerClient, OpenProctorMonitor, detectViaWorker, type MonitorProbes, type ScoredClass, type Violation, type WorkerLike } from '../src';

/** Фейковый воркер: ответы на detect выдаются вручную (reply). */
class FakeWorker implements WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  sent: Array<{ type: string; id?: number }> = [];
  postMessage(message: unknown): void {
    const m = message as { type: string; id?: number };
    this.sent.push(m);
    if (m.type === 'init') queueMicrotask(() => this.onmessage?.({ data: { type: 'ready', backend: 'cpu' } } as MessageEvent));
  }
  reply(id: number, detections: ScoredClass[]): void {
    this.onmessage?.({ data: { type: 'result', id, detections } } as MessageEvent);
  }
  terminate(): void {}
}

const bitmap = (): ImageBitmap => ({ width: 640, height: 480, close: vi.fn() }) as unknown as ImageBitmap;

describe('COCO-SSD в Web Worker (ТЗ §13, ADR-022)', () => {
  it('один запрос одновременно; ответ приходит по id', async () => {
    const w = new FakeWorker();
    const c = new ObjectsWorkerClient(w);
    expect(await c.init('/models/coco_ssd/v/model.json')).toBe('cpu');
    const p = c.detect(bitmap(), 0.25);
    expect(c.busy).toBe(true);
    const extra = bitmap();
    await expect(c.detect(extra, 0.25)).rejects.toThrow(/busy/);
    expect(extra.close).toHaveBeenCalled();
    w.reply(1, [{ class: 'cell phone', score: 0.4 }]);
    expect(await p).toEqual([{ class: 'cell phone', score: 0.4 }]);
    expect(c.busy).toBe(false);
  });

  it('бюджет ожидания: быстрый ответ — сразу (1:1), медленный — null, затем результат отдаётся один раз', async () => {
    vi.stubGlobal('createImageBitmap', async () => bitmap());
    const w = new FakeWorker();
    const c = new ObjectsWorkerClient(w);
    await c.init('m');
    const fast = detectViaWorker(c, {} as ImageBitmapSource, 0.25, 50);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    w.reply(1, [{ class: 'book', score: 0.5 }]);
    expect(await fast).toEqual([{ class: 'book', score: 0.5 }]);
    expect(c.takeLatest()).toBeNull(); // уже обработан

    expect(await detectViaWorker(c, {} as ImageBitmapSource, 0.25, 20)).toBeNull(); // воркер думает дольше бюджета
    expect(await detectViaWorker(c, {} as ImageBitmapSource, 0.25, 20)).toBeNull(); // всё ещё занят — кадр не шлём
    expect(w.sent.filter((m) => m.type === 'detect')).toHaveLength(2);
    w.reply(2, [{ class: 'cell phone', score: 0.9 }]);
    expect(await detectViaWorker(c, {} as ImageBitmapSource, 0.25, 20)).toEqual([{ class: 'cell phone', score: 0.9 }]);
    expect(w.sent.filter((m) => m.type === 'detect')).toHaveLength(2); // поздний результат, без нового кадра
    vi.unstubAllGlobals();
  });

  it('монитор: пока воркер занят (null), проверки лица идут каждую секунду, предметы — когда придёт ответ', async () => {
    let now = 1_000_000;
    let objects: ScoredClass[] | null = null;
    const faceChecks: number[] = [];
    const violations: Violation[] = [];
    const probes: MonitorProbes<string> = {
      objectsFromVideo: async () => objects,
      objectsFromSnapshot: async () => [],
      snapshot: async () => 's',
      verifyFace: async () => {
        faceChecks.push(now);
        return { verified: true, code: 'ok' };
      },
      multipleFaces: async () => false,
      gazeAway: async () => ({ away: false, code: 'gaze_away' }),
    };
    const m = new OpenProctorMonitor({ probes, sensitivity: DEFAULT_SENSITIVITY, toggles: { objects: true, multipleFaces: true, faceMissing: true, faceSubstitution: true, gaze: true }, now: () => now, onViolation: (v) => violations.push(v), onWarning: () => undefined, intervalMs: 1_000_000 });
    m.start();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 3; i++) {
      now += 2100;
      await m.check();
    }
    expect(faceChecks).toHaveLength(4); // старт + 3 проверки: лицо проверяется, хотя предметов нет
    expect(violations).toEqual([]);
    objects = [{ class: 'cell phone', score: 0.6 }];
    now += 2100;
    await m.check();
    expect(violations[0]).toMatchObject({ type: 'phone_detected', details: 'cell phone' });
    m.stop();
  });
});
