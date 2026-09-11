/**
 * Цикл кадров: requestVideoFrameCallback → requestAnimationFrame → setTimeout, троттлинг по
 * AdaptiveFpsController (2–10 FPS, ТЗ §13). Сторожевой таймер продолжает цикл, когда вкладка скрыта
 * (rAF приостанавливается), чтобы таймауты детекторов и локальный risk не «замерзали».
 */
import type { AdaptiveFpsController } from './fps';

export interface FrameLoopOptions {
  controller: AdaptiveFpsController;
  /** Обработка одного кадра; latency измеряется по времени выполнения промиса. */
  onFrame: (monoNowMs: number) => Promise<void> | void;
  video?: HTMLVideoElement | null;
  now?: () => number;
  onError?: (error: unknown) => void;
}

interface VideoWithRvfc {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

export class FrameLoop {
  private running = false;
  private busy = false;
  private lastRunAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private rafHandle: number | null = null;
  private rvfcHandle: number | null = null;
  private fpsEma: number | null = null;
  private processed = 0;
  private readonly opts: FrameLoopOptions;
  private readonly now: () => number;

  constructor(options: FrameLoopOptions) {
    this.opts = options;
    this.now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Фактическая частота обработанных кадров (EMA). */
  get measuredFps(): number {
    return this.fpsEma ?? 0;
  }

  get processedFrames(): number {
    return this.processed;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    this.cancelAll();
  }

  private schedule(): void {
    if (!this.running) return;
    this.cancelAll();
    const wait = Math.max(0, this.opts.controller.intervalMs - (this.now() - this.lastRunAt));
    const video = this.opts.video as (HTMLVideoElement & VideoWithRvfc) | null | undefined;
    const fire = (): void => {
      this.cancelAll();
      void this.step();
    };
    // Сторожевой таймер: срабатывает по интервалу даже без новых кадров/rAF (скрытая вкладка).
    this.timer = setTimeout(fire, wait);
    if (wait === 0) return;
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      this.rvfcHandle = video.requestVideoFrameCallback(() => {
        if (this.now() - this.lastRunAt >= this.opts.controller.intervalMs) fire();
        else this.schedule();
      });
    } else if (typeof requestAnimationFrame === 'function') {
      this.rafHandle = requestAnimationFrame(() => {
        if (this.now() - this.lastRunAt >= this.opts.controller.intervalMs) fire();
        else this.schedule();
      });
    }
  }

  private async step(): Promise<void> {
    if (!this.running) return;
    if (this.busy) {
      this.opts.controller.reportDrop();
      this.schedule();
      return;
    }
    this.busy = true;
    const t0 = this.now();
    const since = t0 - this.lastRunAt;
    this.lastRunAt = t0;
    try {
      await this.opts.onFrame(t0);
      this.opts.controller.reportLatency(this.now() - t0);
      this.processed++;
      if (Number.isFinite(since) && since > 0) {
        const inst = 1000 / since;
        this.fpsEma = this.fpsEma === null ? inst : 0.3 * inst + 0.7 * this.fpsEma;
      }
    } catch (error) {
      this.opts.onError?.(error);
    } finally {
      this.busy = false;
      this.schedule();
    }
  }

  private cancelAll(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.rafHandle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafHandle);
    this.rafHandle = null;
    const video = this.opts.video as (HTMLVideoElement & VideoWithRvfc) | null | undefined;
    if (this.rvfcHandle !== null && video && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(this.rvfcHandle);
    this.rvfcHandle = null;
  }
}
