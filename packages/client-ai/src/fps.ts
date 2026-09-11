/**
 * Адаптивная частота inference 2–10 FPS (ТЗ §13): снижение при латентности выше бюджета
 * кадра или пропусках кадров, повышение при запасе; гистерезис и cooldown против осцилляций.
 */
export interface FpsControllerOptions {
  minFps?: number;
  maxFps?: number;
  initialFps?: number;
  /** Доля интервала кадра, которую может занимать inference (бюджет). */
  budgetRatio?: number;
  /** Сколько подряд «хороших» измерений нужно для повышения FPS. */
  raiseAfter?: number;
  /** Сколько подряд «плохих» измерений нужно для снижения FPS. */
  lowerAfter?: number;
  /** Минимальный интервал между изменениями (в измерениях). */
  cooldownSamples?: number;
  /** Коэффициент EMA латентности. */
  alpha?: number;
}

export class AdaptiveFpsController {
  readonly minFps: number;
  readonly maxFps: number;
  private readonly budgetRatio: number;
  private readonly raiseAfter: number;
  private readonly lowerAfter: number;
  private readonly cooldownSamples: number;
  private readonly alpha: number;
  private current: number;
  private ema: number | null = null;
  private good = 0;
  private bad = 0;
  private sinceChange = 0;
  private drops = 0;
  private forcedCeiling: number | null = null;

  constructor(options: FpsControllerOptions = {}) {
    this.minFps = Math.max(1, options.minFps ?? 2);
    this.maxFps = Math.max(this.minFps, options.maxFps ?? 10);
    this.current = clampFps(options.initialFps ?? Math.min(this.maxFps, Math.max(this.minFps, 5)), this.minFps, this.maxFps);
    this.budgetRatio = options.budgetRatio ?? 0.7;
    this.raiseAfter = options.raiseAfter ?? 8;
    this.lowerAfter = options.lowerAfter ?? 2;
    this.cooldownSamples = options.cooldownSamples ?? 4;
    this.alpha = options.alpha ?? 0.3;
  }

  get fps(): number {
    return this.current;
  }

  get intervalMs(): number {
    return 1000 / this.current;
  }

  get latencyEmaMs(): number | null {
    return this.ema;
  }

  get droppedFrames(): number {
    return this.drops;
  }

  /** Латентность полного цикла inference одного кадра (мс). */
  reportLatency(latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    this.ema = this.ema === null ? latencyMs : this.alpha * latencyMs + (1 - this.alpha) * this.ema;
    this.sinceChange++;
    const budget = this.intervalMs * this.budgetRatio;
    if (this.ema > budget) {
      this.bad++;
      this.good = 0;
    } else if (this.ema < budget * 0.5) {
      this.good++;
      this.bad = 0;
    } else {
      // «Зона нечувствительности» — гистерезис
      this.good = 0;
      this.bad = 0;
    }
    this.apply();
  }

  /** Кадр пропущен (предыдущий ещё в обработке) — трактуем как перегрузку. */
  reportDrop(): void {
    this.drops++;
    this.bad++;
    this.good = 0;
    this.sinceChange++;
    this.apply();
  }

  /** Внешняя деградация устройства (например, батарея/термотроттлинг): ограничить потолок. */
  setCeiling(fps: number | null): void {
    this.forcedCeiling = fps === null ? null : clampFps(fps, this.minFps, this.maxFps);
    if (this.forcedCeiling !== null && this.current > this.forcedCeiling) this.current = this.forcedCeiling;
  }

  reset(): void {
    this.ema = null;
    this.good = 0;
    this.bad = 0;
    this.sinceChange = 0;
    this.drops = 0;
  }

  private apply(): void {
    if (this.sinceChange < this.cooldownSamples) return;
    const ceiling = this.forcedCeiling ?? this.maxFps;
    if (this.bad >= this.lowerAfter && this.current > this.minFps) {
      this.current = clampFps(Math.max(this.minFps, Math.floor(this.current * 0.75)), this.minFps, ceiling);
      this.bad = 0;
      this.sinceChange = 0;
    } else if (this.good >= this.raiseAfter && this.current < ceiling) {
      this.current = clampFps(this.current + 1, this.minFps, ceiling);
      this.good = 0;
      this.sinceChange = 0;
    }
  }
}

function clampFps(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
