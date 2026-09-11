/**
 * Агрегатор SensorStatus (ТЗ §27: студент видит статус camera/mic/screen/network):
 * троттлинг 5 с, эмит только при изменении; heartbeat приложения берёт `current`.
 */
import type { SensorStatus } from '@proctoring/contracts';

export interface SensorAggregatorOptions {
  throttleMs?: number;
  emit: (status: SensorStatus) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export function defaultSensorStatus(): SensorStatus {
  return {
    camera: 'unknown',
    mic: 'unknown',
    screen_share: 'unknown',
    network: 'unknown',
    fullscreen: 'unknown',
    ai_backend: 'unknown',
    ai_fps: 0,
    ai_fallback: false,
    quality: { lighting: 0, blur: 0, fps: 0 },
  };
}

export type SensorPatch = Partial<Omit<SensorStatus, 'quality'>> & { quality?: Partial<SensorStatus['quality']> };

export class SensorAggregator {
  private status: SensorStatus = defaultSensorStatus();
  private lastEmitted: string | null = null;
  private lastEmitAt = -Infinity;
  private pending: unknown = null;
  private readonly throttleMs: number;
  private readonly emitFn: (status: SensorStatus) => void;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(options: SensorAggregatorOptions) {
    this.throttleMs = options.throttleMs ?? 5000;
    this.emitFn = options.emit;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  get current(): SensorStatus {
    return { ...this.status, quality: { ...this.status.quality } };
  }

  update(patch: SensorPatch): void {
    const next: SensorStatus = { ...this.status, ...patch, quality: { ...this.status.quality, ...(patch.quality ?? {}) } };
    next.quality = {
      lighting: roundQ(next.quality.lighting),
      blur: roundQ(next.quality.blur),
      fps: roundQ(next.quality.fps, 1),
    };
    next.ai_fps = roundQ(next.ai_fps, 1);
    this.status = next;
    this.schedule();
  }

  /** Немедленный эмит (например, при старте/остановке). */
  force(): void {
    this.cancel();
    this.doEmit();
  }

  dispose(): void {
    this.cancel();
  }

  private schedule(): void {
    const serialized = JSON.stringify(this.status);
    if (serialized === this.lastEmitted) return;
    const elapsed = this.now() - this.lastEmitAt;
    if (elapsed >= this.throttleMs) {
      this.cancel();
      this.doEmit();
    } else if (this.pending === null) {
      this.pending = this.setTimer(() => {
        this.pending = null;
        this.doEmit();
      }, this.throttleMs - elapsed);
    }
  }

  private doEmit(): void {
    const serialized = JSON.stringify(this.status);
    if (serialized === this.lastEmitted) return;
    this.lastEmitted = serialized;
    this.lastEmitAt = this.now();
    this.emitFn(this.current);
  }

  private cancel(): void {
    if (this.pending !== null) {
      this.clearTimer(this.pending);
      this.pending = null;
    }
  }
}

function roundQ(v: number, digits = 2): number {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
