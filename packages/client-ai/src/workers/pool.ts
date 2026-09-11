/**
 * Worker Pool (ТЗ §13): три задачи (vision / objects / embedder), каждая в своём Web Worker
 * (`new Worker(new URL('./x.worker.js', import.meta.url), { type: 'module' })` — Vite-совместимо).
 * Если Worker/OffscreenCanvas недоступны — та же задача выполняется inline в main thread.
 * Ошибка загрузки модели → состояние `unavailable`, остальные задачи продолжают работать.
 */
import type { InferenceTask, MessagePortLike, TaskInitConfig, TaskInput, TaskKind, TaskOutput, TaskReadyInfo, TaskState, WorkerRequest, WorkerResponse } from './protocol';
import { ModelUnavailableError, attachTaskToPort, errorMessage } from './protocol';
import { FaceLandmarkerTask } from './vision-task';
import { ObjectDetectorTask } from './objects-task';
import { FaceEmbedderTask } from './embedder-task';

export interface WorkerLike {
  postMessage(message: WorkerRequest, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<WorkerResponse>) => void): void;
  addEventListener(type: 'error', listener: (ev: ErrorEvent) => void): void;
  terminate(): void;
}

export interface TaskClientOptions<I extends TaskInput, O extends TaskOutput> {
  kind: TaskKind;
  /** Фабрика Worker; если не задана или Worker недоступен — inline. */
  createWorker?: (() => WorkerLike) | null;
  createInline: () => InferenceTask<I, O>;
  preferWorker?: boolean;
  /** Таймаут одного запроса (мс); превышение считается ошибкой кадра, не фатальной. */
  timeoutMs?: number;
}

export function workerSupported(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function';
}

interface Pending {
  resolve: (value: WorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Клиент одной задачи: одинаковый API для worker и inline режимов. */
export class TaskClient<I extends TaskInput = TaskInput, O extends TaskOutput = TaskOutput> {
  readonly kind: TaskKind;
  private worker: WorkerLike | null = null;
  private inline: InferenceTask<I, O> | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stateValue: TaskState = 'idle';
  private infoValue: TaskReadyInfo | null = null;
  private lastErrorValue: string | null = null;
  private busyValue = false;
  private readonly opts: TaskClientOptions<I, O>;
  mode: 'worker' | 'inline' = 'inline';

  constructor(options: TaskClientOptions<I, O>) {
    this.kind = options.kind;
    this.opts = options;
  }

  get state(): TaskState {
    return this.stateValue;
  }

  get info(): TaskReadyInfo | null {
    return this.infoValue;
  }

  get lastError(): string | null {
    return this.lastErrorValue;
  }

  get busy(): boolean {
    return this.busyValue;
  }

  get ready(): boolean {
    return this.stateValue === 'ready';
  }

  async init(config: TaskInitConfig): Promise<TaskReadyInfo | null> {
    if (this.stateValue === 'disposed') return null;
    this.stateValue = 'loading';
    const useWorker = (this.opts.preferWorker ?? true) && !!this.opts.createWorker && workerSupported();
    try {
      if (useWorker) {
        try {
          this.worker = this.opts.createWorker!();
          this.mode = 'worker';
          this.worker.addEventListener('message', (ev) => this.onMessage(ev.data));
          this.worker.addEventListener('error', (ev) => this.failAll(new Error(`worker error: ${ev.message}`)));
        } catch {
          this.worker = null;
        }
      }
      if (this.worker) {
        const res = await this.request({ type: 'init', id: 0, config }, [], 60_000);
        if (res.type !== 'ready') throw new ModelUnavailableError(this.kind, 'unexpected init response');
        this.infoValue = res.info;
      } else {
        this.mode = 'inline';
        this.inline = this.opts.createInline();
        this.infoValue = await this.inline.init(config);
      }
      this.stateValue = 'ready';
      return this.infoValue;
    } catch (error) {
      // Воркер не смог поднять модель. Причина часто средовая, а не фатальная: загрузчик
      // MediaPipe — классический скрипт с неявным глобалом, и в module-воркере он не выполняется
      // («ModuleFactory not set»). В основном потоке тот же загрузчик работает через <script>,
      // поэтому один раз пробуем ту же задачу инлайном, прежде чем признать модель недоступной.
      if (this.worker) {
        this.lastErrorValue = errorMessage(error);
        this.terminate();
        try {
          this.mode = 'inline';
          this.inline = this.opts.createInline();
          this.infoValue = await this.inline.init(config);
          this.stateValue = 'ready';
          return this.infoValue;
        } catch (inlineError) {
          this.lastErrorValue = errorMessage(inlineError);
          this.inline?.dispose();
          this.inline = null;
        }
      } else {
        this.lastErrorValue = errorMessage(error);
      }
      this.stateValue = 'unavailable';
      this.terminate();
      return null;
    }
  }

  async run(input: I, transfer: Transferable[] = []): Promise<O> {
    if (this.stateValue !== 'ready') throw new ModelUnavailableError(this.kind, this.lastErrorValue ?? `task ${this.kind} is ${this.stateValue}`);
    this.busyValue = true;
    try {
      if (this.worker) {
        const res = await this.request({ type: 'run', id: 0, input }, transfer, this.opts.timeoutMs ?? 10_000);
        if (res.type === 'result') return res.output as O;
        throw new Error('unexpected run response');
      }
      return await this.inline!.run(input);
    } catch (error) {
      if (error instanceof ModelUnavailableError) {
        this.lastErrorValue = error.message;
        this.stateValue = 'unavailable';
        this.terminate();
      }
      throw error;
    } finally {
      this.busyValue = false;
    }
  }

  dispose(): void {
    if (this.stateValue === 'disposed') return;
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'dispose', id: this.nextId++ });
      } catch {
        /* ignore */
      }
    }
    this.terminate();
    this.inline?.dispose();
    this.inline = null;
    this.stateValue = 'disposed';
  }

  private request(message: WorkerRequest, transfer: Transferable[], timeoutMs: number): Promise<WorkerResponse> {
    const id = this.nextId++;
    const msg = { ...message, id } as WorkerRequest;
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.kind}: worker timeout (${timeoutMs} ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.worker!.postMessage(msg, transfer);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onMessage(res: WorkerResponse): void {
    const p = this.pending.get(res.id);
    if (!p) return;
    this.pending.delete(res.id);
    if (p.timer) clearTimeout(p.timer);
    if (res.type === 'error') p.reject(res.fatal ? new ModelUnavailableError(this.kind, res.message) : new Error(res.message));
    else p.resolve(res);
  }

  private failAll(error: Error): void {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
      this.pending.delete(id);
    }
  }

  private terminate(): void {
    this.failAll(new Error(`${this.kind}: terminated`));
    try {
      this.worker?.terminate();
    } catch {
      /* ignore */
    }
    this.worker = null;
  }
}

export type WorkerFactories = Partial<Record<TaskKind, () => WorkerLike>>;

/** Фабрики воркеров по умолчанию (Vite/webpack распознают шаблон new Worker(new URL(...))). */
export function defaultWorkerFactories(): WorkerFactories {
  return {
    vision: () => new Worker(new URL('./vision.worker.js', import.meta.url), { type: 'module', name: 'proctoring-vision' }) as unknown as WorkerLike,
    objects: () => new Worker(new URL('./objects.worker.js', import.meta.url), { type: 'module', name: 'proctoring-objects' }) as unknown as WorkerLike,
    embedder: () => new Worker(new URL('./embedder.worker.js', import.meta.url), { type: 'module', name: 'proctoring-embedder' }) as unknown as WorkerLike,
  };
}

/** In-process «воркер» поверх MessageChannel-подобного порта — для тестов протокола без реального Worker. */
export function inlineWorker(task: InferenceTask): WorkerLike {
  const listeners: Array<(ev: MessageEvent<WorkerResponse>) => void> = [];
  const port: MessagePortLike = {
    postMessage: (message) => {
      for (const l of listeners) queueMicrotask(() => l({ data: message } as MessageEvent<WorkerResponse>));
    },
    addEventListener: (_type, listener) => {
      requestListeners.push(listener);
    },
  };
  const requestListeners: Array<(ev: MessageEvent<WorkerRequest>) => void> = [];
  attachTaskToPort(task, port);
  return {
    postMessage: (message) => {
      for (const l of requestListeners) queueMicrotask(() => l({ data: message } as MessageEvent<WorkerRequest>));
    },
    addEventListener: ((type: string, listener: unknown) => {
      if (type === 'message') listeners.push(listener as (ev: MessageEvent<WorkerResponse>) => void);
    }) as WorkerLike['addEventListener'],
    terminate: () => {
      listeners.length = 0;
      requestListeners.length = 0;
    },
  };
}

export interface WorkerPoolOptions {
  preferWorker?: boolean;
  factories?: WorkerFactories | null;
  inlineTasks?: Partial<{ vision: () => InferenceTask; objects: () => InferenceTask; embedder: () => InferenceTask }>;
  timeoutMs?: number;
}

export class WorkerPool {
  readonly vision: TaskClient;
  readonly objects: TaskClient;
  readonly embedder: TaskClient;

  constructor(options: WorkerPoolOptions = {}) {
    const factories = options.factories === undefined ? defaultWorkerFactories() : options.factories;
    const mk = (kind: TaskKind, inline: () => InferenceTask): TaskClient =>
      new TaskClient({ kind, createWorker: factories?.[kind] ?? null, createInline: inline, preferWorker: options.preferWorker, timeoutMs: options.timeoutMs });
    this.vision = mk('vision', options.inlineTasks?.vision ?? (() => new FaceLandmarkerTask()));
    this.objects = mk('objects', options.inlineTasks?.objects ?? (() => new ObjectDetectorTask()));
    this.embedder = mk('embedder', options.inlineTasks?.embedder ?? (() => new FaceEmbedderTask()));
  }

  get clients(): TaskClient[] {
    return [this.vision, this.objects, this.embedder];
  }

  client(kind: TaskKind): TaskClient {
    return kind === 'vision' ? this.vision : kind === 'objects' ? this.objects : this.embedder;
  }

  states(): Record<TaskKind, TaskState> {
    return { vision: this.vision.state, objects: this.objects.state, embedder: this.embedder.state };
  }

  dispose(): void {
    for (const c of this.clients) c.dispose();
  }
}
