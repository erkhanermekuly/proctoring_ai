/** GAZE_AWAY: слабый вспомогательный сигнал (ТЗ §13) — только low severity, confidence ≤ 0.6. */
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import type { GazeProxy } from '../vision/gaze';
import { clamp01, median } from '../util/math';

export interface GazeBaseline {
  x: number;
  y: number;
  samples: number;
}

export interface GazeProxyOptions {
  awaySeconds: number;
  emit: EmissionHandler;
  calibrationSeconds?: number;
  minCalibrationSamples?: number;
  /** Порог смещения радужки (доли, 0..1). */
  offsetThreshold?: number;
  maxConfidence?: number;
  releaseMs?: number;
  maxSegmentMs?: number;
  onCalibrated?: (baseline: GazeBaseline) => void;
}

export interface GazeObservation {
  gaze: GazeProxy | null;
  quality: number;
  /** Если голова уже отвёрнута, gaze не считаем (не дублируем HEAD_AWAY). */
  headAway?: boolean;
}

export class GazeProxyDetector {
  readonly tracker: EpisodeTracker;
  private baseline: GazeBaseline | null = null;
  private calibStart: number | null = null;
  private xs: number[] = [];
  private ys: number[] = [];
  private readonly threshold: number;
  private readonly maxConfidence: number;
  private readonly calibrationMs: number;
  private readonly minSamples: number;
  private readonly onCalibrated: GazeProxyOptions['onCalibrated'];

  constructor(options: GazeProxyOptions) {
    this.threshold = options.offsetThreshold ?? 0.35;
    this.maxConfidence = options.maxConfidence ?? 0.6;
    this.calibrationMs = (options.calibrationSeconds ?? 5) * 1000;
    this.minSamples = options.minCalibrationSamples ?? 8;
    this.onCalibrated = options.onCalibrated;
    this.tracker = boundTracker(
      { eventType: 'GAZE_AWAY', detector: 'gaze_proxy', emit: options.emit, severityFor: () => 'low' },
      { minDurationMs: options.awaySeconds * 1000, releaseMs: options.releaseMs ?? 800, maxSegmentMs: options.maxSegmentMs },
    );
  }

  get calibrated(): boolean {
    return this.baseline !== null;
  }

  get currentBaseline(): GazeBaseline | null {
    return this.baseline;
  }

  recalibrate(): void {
    this.baseline = null;
    this.calibStart = null;
    this.xs = [];
    this.ys = [];
    this.tracker.reset();
  }

  update(obs: GazeObservation, nowMs: number): void {
    if (!obs.gaze || !obs.gaze.valid || obs.headAway) {
      this.tracker.tick(nowMs);
      return;
    }
    if (!this.baseline) {
      if (this.calibStart === null) this.calibStart = nowMs;
      this.xs.push(obs.gaze.x);
      this.ys.push(obs.gaze.y);
      if (nowMs - this.calibStart >= this.calibrationMs && this.xs.length >= this.minSamples) {
        this.baseline = { x: median(this.xs), y: median(this.ys), samples: this.xs.length };
        this.onCalibrated?.(this.baseline);
      }
      return;
    }
    const dx = Math.abs(obs.gaze.x - this.baseline.x);
    const dy = Math.abs(obs.gaze.y - this.baseline.y);
    const offset = Math.max(dx, dy);
    const active = offset >= this.threshold;
    const confidence = active ? Math.min(this.maxConfidence, clamp01(0.3 + (offset - this.threshold))) : 0;
    this.tracker.update(active, { confidence, quality: clamp01(obs.quality), payload: { offset_x: round2(dx), offset_y: round2(dy) } }, nowMs);
  }

  tick(nowMs: number): void {
    this.tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    this.tracker.close(nowMs);
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
