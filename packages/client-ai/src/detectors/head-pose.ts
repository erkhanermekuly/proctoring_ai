/**
 * HEAD_AWAY: длительный поворот головы относительно индивидуальной калибровки (ТЗ §13).
 * Калибровка: медиана yaw/pitch за первые calibrationSeconds с лицом в кадре.
 */
import type { Severity } from '@proctoring/contracts';
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import type { HeadPose } from '../vision/pose';
import { clamp01, median } from '../util/math';

export interface HeadPoseBaseline {
  yaw: number;
  pitch: number;
  samples: number;
}

export interface HeadPoseOptions {
  awaySeconds: number;
  emit: EmissionHandler;
  calibrationSeconds?: number;
  minCalibrationSamples?: number;
  yawThresholdDeg?: number;
  pitchThresholdDeg?: number;
  releaseMs?: number;
  maxSegmentMs?: number;
  onCalibrated?: (baseline: HeadPoseBaseline) => void;
}

export interface HeadPoseObservation {
  pose: HeadPose | null;
  quality: number;
}

export class HeadPoseDetector {
  readonly tracker: EpisodeTracker;
  private baseline: HeadPoseBaseline | null = null;
  private calibStart: number | null = null;
  private yawSamples: number[] = [];
  private pitchSamples: number[] = [];
  private readonly opts: Required<Omit<HeadPoseOptions, 'emit' | 'onCalibrated' | 'maxSegmentMs'>>;
  private readonly onCalibrated: HeadPoseOptions['onCalibrated'];
  private lastDeviation = 0;

  constructor(options: HeadPoseOptions) {
    this.opts = {
      awaySeconds: options.awaySeconds,
      calibrationSeconds: options.calibrationSeconds ?? 5,
      minCalibrationSamples: options.minCalibrationSamples ?? 8,
      yawThresholdDeg: options.yawThresholdDeg ?? 30,
      pitchThresholdDeg: options.pitchThresholdDeg ?? 25,
      releaseMs: options.releaseMs ?? 800,
    };
    this.onCalibrated = options.onCalibrated;
    const awayMs = options.awaySeconds * 1000;
    this.tracker = boundTracker(
      {
        eventType: 'HEAD_AWAY',
        detector: 'head_pose',
        emit: options.emit,
        severityFor: (durationMs, _conf, payload): Severity => {
          const dev = typeof payload.deviation === 'number' ? payload.deviation : 1;
          return durationMs >= awayMs * 3 || dev >= 2 ? 'medium' : 'low';
        },
      },
      { minDurationMs: awayMs, releaseMs: this.opts.releaseMs, maxSegmentMs: options.maxSegmentMs },
    );
  }

  get calibrated(): boolean {
    return this.baseline !== null;
  }

  get currentBaseline(): HeadPoseBaseline | null {
    return this.baseline;
  }

  /** Текущее нормированное отклонение (1 = порог). */
  get deviation(): number {
    return this.lastDeviation;
  }

  recalibrate(): void {
    this.baseline = null;
    this.calibStart = null;
    this.yawSamples = [];
    this.pitchSamples = [];
    this.tracker.reset();
  }

  update(obs: HeadPoseObservation, nowMs: number): void {
    if (!obs.pose) {
      this.lastDeviation = 0;
      this.tracker.tick(nowMs);
      return;
    }
    if (!this.baseline) {
      this.calibrate(obs.pose, nowMs);
      return;
    }
    const dyaw = Math.abs(obs.pose.yaw - this.baseline.yaw) / this.opts.yawThresholdDeg;
    const dpitch = Math.abs(obs.pose.pitch - this.baseline.pitch) / this.opts.pitchThresholdDeg;
    const deviation = Math.max(dyaw, dpitch);
    this.lastDeviation = deviation;
    const active = deviation >= 1;
    const confidence = active ? clamp01(0.5 + 0.5 * Math.min(1, deviation - 1)) : 0;
    this.tracker.update(
      active,
      { confidence, quality: clamp01(obs.quality), payload: { deviation: round2(deviation), yaw: round2(obs.pose.yaw), pitch: round2(obs.pose.pitch), baseline_yaw: round2(this.baseline.yaw), baseline_pitch: round2(this.baseline.pitch) } },
      nowMs,
    );
  }

  tick(nowMs: number): void {
    this.tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    this.tracker.close(nowMs);
  }

  private calibrate(pose: HeadPose, nowMs: number): void {
    if (this.calibStart === null) this.calibStart = nowMs;
    // Пока калибруемся — берём только «спокойные» позы (< 45°), иначе baseline съедет.
    if (Math.abs(pose.yaw) < 45 && Math.abs(pose.pitch) < 45) {
      this.yawSamples.push(pose.yaw);
      this.pitchSamples.push(pose.pitch);
    }
    if (nowMs - this.calibStart >= this.opts.calibrationSeconds * 1000 && this.yawSamples.length >= this.opts.minCalibrationSamples) {
      this.baseline = { yaw: median(this.yawSamples), pitch: median(this.pitchSamples), samples: this.yawSamples.length };
      this.onCalibrated?.(this.baseline);
    }
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
