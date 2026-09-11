/**
 * Temporal state machine эпизода (ТЗ §13: temporal confirmation, гистерезис, cooldown).
 *
 * idle → candidate (условие стало истинным) → active (подтверждено: длительность ≥ minDurationMs
 * и/или число выборок ≥ minSamples) → закрытие после releaseMs без активности → cooldown.
 * Длинные эпизоды режутся на сегменты по maxSegmentMs (каждый сегмент — отдельное серверное событие).
 */
import { uuid } from '../util/uuid';
import { clamp01 } from '../util/math';

export interface EpisodeSample {
  confidence: number;
  quality: number;
  payload?: Record<string, unknown>;
}

export interface EpisodeOpen {
  episodeId: string;
  startedAtMs: number;
  confidence: number;
  quality: number;
  payload: Record<string, unknown>;
}

export interface EpisodeSegment {
  episodeId: string;
  segmentIndex: number;
  startedAtMs: number;
  endedAtMs: number;
  /** true — эпизод завершён этим сегментом; false — промежуточный сегмент длинного эпизода. */
  final: boolean;
  /** Среднее confidence по выборкам сегмента. */
  confidence: number;
  quality: number;
  samples: number;
  payload: Record<string, unknown>;
}

export interface EpisodeTrackerOptions {
  /** Минимальная длительность для подтверждения (мс). */
  minDurationMs: number;
  /** Минимальное число выборок для подтверждения (K кадров). */
  minSamples?: number;
  /** 'and' — нужны оба условия; 'or' — любое (объекты: ≥ K кадров ИЛИ ≥ N секунд). */
  confirmMode?: 'and' | 'or';
  /** Сколько мс без активности нужно для закрытия (гистерезис). */
  releaseMs?: number;
  /** После закрытия новая активность игнорируется столько мс. */
  cooldownMs?: number;
  /** Максимальная длина сегмента (мс), по умолчанию 30 000. */
  maxSegmentMs?: number;
  onOpen?: (open: EpisodeOpen) => void;
  onSegment?: (segment: EpisodeSegment) => void;
  idFactory?: () => string;
}

export type EpisodePhase = 'idle' | 'candidate' | 'active';

export interface EpisodeSnapshot {
  episodeId: string;
  phase: EpisodePhase;
  startedAtMs: number;
  durationMs: number;
  confidence: number;
  quality: number;
  samples: number;
}

export const DEFAULT_MAX_SEGMENT_MS = 30_000;

export class EpisodeTracker {
  private readonly opts: Required<Omit<EpisodeTrackerOptions, 'onOpen' | 'onSegment' | 'idFactory'>>;
  private readonly onOpen: EpisodeTrackerOptions['onOpen'];
  private readonly onSegment: EpisodeTrackerOptions['onSegment'];
  private readonly idFactory: () => string;
  private phase: EpisodePhase = 'idle';
  private episodeId = '';
  private startedAtMs = 0;
  private segmentStartMs = 0;
  private segmentIndex = 0;
  private lastActiveMs = 0;
  private confSum = 0;
  private qualSum = 0;
  private count = 0;
  private totalSamples = 0;
  private payload: Record<string, unknown> = {};
  private cooldownUntil = -Infinity;

  constructor(options: EpisodeTrackerOptions) {
    this.opts = {
      minDurationMs: Math.max(0, options.minDurationMs),
      minSamples: Math.max(1, options.minSamples ?? 1),
      confirmMode: options.confirmMode ?? 'and',
      releaseMs: options.releaseMs ?? 500,
      cooldownMs: options.cooldownMs ?? 0,
      maxSegmentMs: options.maxSegmentMs ?? DEFAULT_MAX_SEGMENT_MS,
    };
    this.onOpen = options.onOpen;
    this.onSegment = options.onSegment;
    this.idFactory = options.idFactory ?? uuid;
  }

  get state(): EpisodePhase {
    return this.phase;
  }

  get current(): EpisodeSnapshot | null {
    if (this.phase === 'idle') return null;
    return {
      episodeId: this.episodeId,
      phase: this.phase,
      startedAtMs: this.startedAtMs,
      durationMs: this.lastActiveMs - this.startedAtMs,
      confidence: this.meanConf(),
      quality: this.meanQual(),
      samples: this.totalSamples,
    };
  }

  update(active: boolean, sample: EpisodeSample, nowMs: number): void {
    if (active) {
      if (this.phase === 'idle') {
        if (nowMs < this.cooldownUntil) return;
        this.begin(nowMs);
      }
      this.accumulate(sample, nowMs);
      if (this.phase === 'candidate' && this.isConfirmed(nowMs)) {
        this.phase = 'active';
        this.onOpen?.({ episodeId: this.episodeId, startedAtMs: this.startedAtMs, confidence: this.meanConf(), quality: this.meanQual(), payload: { ...this.payload } });
      }
      if (this.phase === 'active' && nowMs - this.segmentStartMs >= this.opts.maxSegmentMs) this.split(nowMs);
      return;
    }
    this.tick(nowMs);
  }

  /** Проверка таймаутов без новой выборки (вызывать периодически). */
  tick(nowMs: number): void {
    if (this.phase === 'idle') return;
    if (nowMs - this.lastActiveMs >= this.opts.releaseMs) {
      if (this.phase === 'active') this.finish(nowMs);
      else this.drop();
      return;
    }
    if (this.phase === 'active' && nowMs - this.segmentStartMs >= this.opts.maxSegmentMs) this.split(nowMs);
  }

  /** Принудительное закрытие (stop движка / потеря сенсора). */
  close(nowMs: number): void {
    if (this.phase === 'active') this.finish(nowMs);
    else if (this.phase === 'candidate') this.drop();
  }

  reset(): void {
    this.phase = 'idle';
    this.cooldownUntil = -Infinity;
    this.count = 0;
    this.totalSamples = 0;
    this.confSum = 0;
    this.qualSum = 0;
    this.payload = {};
  }

  private begin(nowMs: number): void {
    this.phase = 'candidate';
    this.episodeId = this.idFactory();
    this.startedAtMs = nowMs;
    this.segmentStartMs = nowMs;
    this.segmentIndex = 0;
    this.lastActiveMs = nowMs;
    this.confSum = 0;
    this.qualSum = 0;
    this.count = 0;
    this.totalSamples = 0;
    this.payload = {};
  }

  private accumulate(sample: EpisodeSample, nowMs: number): void {
    this.confSum += clamp01(sample.confidence);
    this.qualSum += clamp01(sample.quality);
    this.count++;
    this.totalSamples++;
    this.lastActiveMs = nowMs;
    if (sample.payload) this.payload = { ...this.payload, ...sample.payload };
  }

  private isConfirmed(nowMs: number): boolean {
    const byDuration = nowMs - this.startedAtMs >= this.opts.minDurationMs;
    const bySamples = this.totalSamples >= this.opts.minSamples;
    return this.opts.confirmMode === 'or' ? byDuration || bySamples : byDuration && bySamples;
  }

  private split(nowMs: number): void {
    this.emitSegment(nowMs, false);
    this.segmentIndex++;
    this.segmentStartMs = nowMs;
    this.confSum = 0;
    this.qualSum = 0;
    this.count = 0;
  }

  private finish(nowMs: number): void {
    const endedAt = Math.max(this.segmentStartMs, this.lastActiveMs);
    this.emitSegment(endedAt, true);
    this.cooldownUntil = nowMs + this.opts.cooldownMs;
    this.phase = 'idle';
  }

  private drop(): void {
    this.phase = 'idle';
  }

  private emitSegment(endedAtMs: number, final: boolean): void {
    this.onSegment?.({
      episodeId: this.episodeId,
      segmentIndex: this.segmentIndex,
      startedAtMs: this.segmentStartMs,
      endedAtMs,
      final,
      confidence: this.meanConf(),
      quality: this.meanQual(),
      samples: this.count,
      payload: { ...this.payload },
    });
  }

  private meanConf(): number {
    return this.count > 0 ? this.confSum / this.count : 0;
  }

  private meanQual(): number {
    return this.count > 0 ? this.qualSum / this.count : 0;
  }
}
