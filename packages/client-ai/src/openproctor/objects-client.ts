/**
 * Клиент COCO-SSD в Web Worker (objects-worker.ts). Один запрос одновременно: пока воркер занят, новые кадры
 * не отправляются, а готовый результат отдаётся следующей проверке цикла (takeLatest).
 */
import type { ScoredClass } from './objects';

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  terminate(): void;
}

export class ObjectsWorkerClient {
  private seq = 0;
  private pending: { id: number; resolve: (r: ScoredClass[]) => void; reject: (e: Error) => void } | null = null;
  private latest: ScoredClass[] | null = null;
  private readyWaiter: { resolve: (b: 'webgl' | 'cpu') => void; reject: (e: Error) => void } | null = null;
  backend: 'webgl' | 'cpu' | null = null;

  constructor(private readonly worker: WorkerLike) {
    worker.onmessage = (ev) => this.onMessage(ev.data as { type: string; id?: number | null; backend?: 'webgl' | 'cpu'; detections?: ScoredClass[]; message?: string });
    worker.onerror = (ev) => this.fail(new Error(ev.message || 'objects worker error'));
  }

  /** Загрузка модели в воркере; ошибка/таймаут → вызывающий переходит на основной поток. */
  init(modelUrl: string, timeoutMs = 180_000): Promise<'webgl' | 'cpu'> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('objects worker init timeout')), timeoutMs);
      this.readyWaiter = {
        resolve: (b) => {
          clearTimeout(timer);
          resolve(b);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.worker.postMessage({ type: 'init', modelUrl });
    });
  }

  get busy(): boolean {
    return this.pending !== null;
  }

  /** Результат, пришедший после того, как проверка перестала его ждать (отдаётся один раз). */
  takeLatest(): ScoredClass[] | null {
    const r = this.latest;
    this.latest = null;
    return r;
  }

  detect(bitmap: ImageBitmap, minScore: number): Promise<ScoredClass[]> {
    if (this.pending) {
      bitmap.close();
      return Promise.reject(new Error('objects worker busy'));
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject };
      this.latest = null;
      this.worker.postMessage({ type: 'detect', id, bitmap, minScore }, [bitmap]);
    });
  }

  dispose(): void {
    this.fail(new Error('disposed'));
    this.worker.terminate();
  }

  private onMessage(m: { type: string; id?: number | null; backend?: 'webgl' | 'cpu'; detections?: ScoredClass[]; message?: string }): void {
    if (m.type === 'ready' && m.backend) {
      this.backend = m.backend;
      this.readyWaiter?.resolve(m.backend);
      this.readyWaiter = null;
      return;
    }
    if (m.type === 'error' && (m.id === null || m.id === undefined)) {
      this.readyWaiter?.reject(new Error(m.message ?? 'objects worker init failed'));
      this.readyWaiter = null;
      return;
    }
    const p = this.pending;
    if (!p || m.id !== p.id) return;
    this.pending = null;
    if (m.type === 'result') {
      this.latest = m.detections ?? [];
      p.resolve(m.detections ?? []);
    } else p.reject(new Error(m.message ?? 'objects worker detect failed'));
  }

  private fail(e: Error): void {
    this.readyWaiter?.reject(e);
    this.readyWaiter = null;
    this.pending?.reject(e);
    this.pending = null;
  }
}
