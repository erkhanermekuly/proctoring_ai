import type { ClientEvent } from "./events";

/**
 * HEAD_AWAY (ТЗ §13, §34: low): длительный поворот головы относительно ИНДИВИДУАЛЬНОЙ
 * калибровки. Первые `calibrationMs` пригодных кадров дают медиану прокси-рыскания
 * (камера может стоять сбоку — это не нарушение); событие — только после `sustainMs`
 * непрерывного отклонения больше `threshold`. Кадры низкого качества, без лица или с
 * несколькими лицами не учитываются: не подтверждают и не сбрасывают эпизод (плохой свет не
 * повышает риск).
 */
export interface HeadPoseOptions {
  /** |yaw - baseline| в межзрачковых расстояниях, по умолчанию 0.25 (≈30°). */
  threshold?: number;
  sustainMs?: number;
  calibrationMs?: number;
  minCalibrationSamples?: number;
  minQuality?: number;
  minConfidence?: number;
  /** Разрыв между пригодными кадрами, после которого эпизод начинается заново. */
  maxGapMs?: number;
}

export interface HeadPoseSample {
  yaw: number | null;
  faceCount: number;
  confidence: number;
  quality: number;
}

const DEFAULTS: Required<HeadPoseOptions> = {
  threshold: 0.25,
  sustainMs: 3_000,
  calibrationMs: 10_000,
  minCalibrationSamples: 8,
  minQuality: 0.3,
  minConfidence: 0.6,
  maxGapMs: 1_500,
};

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export class HeadPoseTemporalDetector {
  private readonly options: Required<HeadPoseOptions>;
  private calibration: number[] = [];
  private calibrationStartedAt: number | null = null;
  private baselineValue: number | null = null;
  private runStartedAt: number | null = null;
  private lastValidAt: number | null = null;
  private emitted = false;
  private peakDelta = 0;

  constructor(
    private readonly emit: (event: ClientEvent) => void,
    private readonly modelVersion: string,
    options: HeadPoseOptions = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Базовый уровень после калибровки (null — ещё калибруется). */
  get baseline(): number | null {
    return this.baselineValue;
  }

  observe(sample: HeadPoseSample, timestampMs: number): void {
    const { minQuality, minConfidence, maxGapMs } = this.options;
    if (sample.yaw === null || sample.faceCount !== 1 || sample.quality < minQuality || sample.confidence < minConfidence) {
      return;
    }
    if (this.lastValidAt !== null && timestampMs - this.lastValidAt > maxGapMs) this.resetRun();
    this.lastValidAt = timestampMs;
    if (this.baselineValue === null) {
      this.calibrate(sample.yaw, timestampMs);
      return;
    }
    const delta = sample.yaw - this.baselineValue;
    if (Math.abs(delta) <= this.options.threshold) {
      this.resetRun();
      return;
    }
    this.runStartedAt ??= timestampMs;
    this.peakDelta = Math.abs(delta) > Math.abs(this.peakDelta) ? delta : this.peakDelta;
    if (this.emitted || timestampMs - this.runStartedAt < this.options.sustainMs) return;
    this.emitted = true;
    const strength = Math.min(1, Math.abs(this.peakDelta) / (this.options.threshold * 2));
    this.emit({
      event_type: "HEAD_AWAY",
      source: "client_ai",
      started_at: new Date(this.runStartedAt).toISOString(),
      ended_at: new Date(timestampMs).toISOString(),
      severity: "low",
      confidence: Math.min(1, sample.confidence * (0.5 + strength / 2)),
      quality_score: sample.quality,
      model_version: `${this.modelVersion}+yaw-proxy-v1`,
      payload: {
        duration_ms: timestampMs - this.runStartedAt,
        yaw_delta: Math.round(this.peakDelta * 1000) / 1000,
        baseline: Math.round(this.baselineValue * 1000) / 1000,
        direction: this.peakDelta > 0 ? "left" : "right",
      },
    });
  }

  private calibrate(yaw: number, timestampMs: number): void {
    this.calibrationStartedAt ??= timestampMs;
    this.calibration.push(yaw);
    const elapsed = timestampMs - this.calibrationStartedAt;
    if (elapsed >= this.options.calibrationMs && this.calibration.length >= this.options.minCalibrationSamples) {
      this.baselineValue = median(this.calibration);
      this.calibration = [];
    }
  }

  private resetRun(): void {
    this.runStartedAt = null;
    this.emitted = false;
    this.peakDelta = 0;
  }
}
