import type { ClientEvent } from "./events";

/**
 * HEAD_AWAY (ТЗ §13, §34: low): голова долго повёрнута в сторону или опущена относительно
 * ИНДИВИДУАЛЬНОЙ калибровки. Первые `calibrationMs` пригодных кадров дают медиану положения
 * (камера может стоять сбоку или выше лица — это не нарушение); событие — только после
 * `sustainMs` непрерывного отклонения больше порога. Кадры низкого качества, без лица или с
 * несколькими лицами не учитываются: не подтверждают и не сбрасывают эпизод (плохой свет не
 * повышает риск).
 *
 * Поворот в сторону — прокси рыскания по ключевым точкам детектора лица. Наклон вниз — угол
 * головы из матрицы Face Landmarker. Он занижает настоящий наклон примерно втрое: голова на 45°
 * ниже исходного положения даёт около 15° (половина кадров — от 11° до 18°), на 15° ниже —
 * около 6° (от 4° до 8°); замер на наборе Pointing'04, см. docs/ai/model-cards.md §6.1. Поэтому
 * порог мал. Взгляд (глаза) в событии не участвует. Пока студент печатает, наклон не считается:
 * смотреть на клавиатуру — не нарушение.
 */
export interface HeadPoseOptions {
  /** |yaw - baseline| в межзрачковых расстояниях, по умолчанию 0.25 (≈30°). */
  threshold?: number;
  /** Наклон вниз от исходного положения в градусах оценки Face Landmarker, по умолчанию 12. */
  pitchDownThreshold?: number;
  sustainMs?: number;
  calibrationMs?: number;
  minCalibrationSamples?: number;
  minQuality?: number;
  minConfidence?: number;
  /** Разрыв между пригодными кадрами, после которого эпизод начинается заново. */
  maxGapMs?: number;
  /** Столько после нажатия клавиши наклон вниз не считается. */
  typingGraceMs?: number;
}

export interface HeadPoseSample {
  yaw: number | null;
  /** Наклон головы по Face Landmarker, градусы; вниз — отрицательный. Нет оценки — null. */
  pitch?: number | null;
  faceCount: number;
  confidence: number;
  quality: number;
}

/** Суффикс `model_version` событий HEAD_AWAY: v2 добавила наклон вниз к повороту в сторону. */
export const HEAD_POSE_VERSION_SUFFIX = "+head-pose-v2";
/** Прежний суффикс (только поворот в сторону): им помечены события до v2. */
export const LEGACY_HEAD_POSE_VERSION_SUFFIX = "+yaw-proxy-v1";

/** Пауза после нажатия клавиши, пока взгляд вниз считается взглядом на клавиатуру. */
export const TYPING_GRACE_MS = 2_000;

const DEFAULTS: Required<HeadPoseOptions> = {
  threshold: 0.25,
  pitchDownThreshold: 12,
  sustainMs: 3_000,
  calibrationMs: 10_000,
  minCalibrationSamples: 8,
  minQuality: 0.3,
  minConfidence: 0.6,
  maxGapMs: 1_500,
  typingGraceMs: TYPING_GRACE_MS,
};

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Исходное положение по одной оси: медиана первых секунд. */
class Baseline {
  value: number | null = null;
  private samples: number[] = [];
  private startedAt: number | null = null;

  add(sample: number, timestampMs: number, options: Required<HeadPoseOptions>): void {
    this.startedAt ??= timestampMs;
    this.samples.push(sample);
    if (timestampMs - this.startedAt < options.calibrationMs || this.samples.length < options.minCalibrationSamples) return;
    this.value = median(this.samples);
    this.samples = [];
  }
}

/** Непрерывное отклонение по одной оси. */
class Run {
  startedAt: number | null = null;
  lastAt: number | null = null;
  emitted = false;
  peak = 0;

  reset(): void {
    this.startedAt = null;
    this.lastAt = null;
    this.emitted = false;
    this.peak = 0;
  }

  /** Учитывает кадр с отклонением `delta`; true — эпизод длится `sustainMs` и ещё не отправлен. */
  extend(delta: number, timestampMs: number, sustainMs: number): boolean {
    this.startedAt ??= timestampMs;
    this.lastAt = timestampMs;
    if (Math.abs(delta) > Math.abs(this.peak)) this.peak = delta;
    return !this.emitted && timestampMs - this.startedAt >= sustainMs;
  }
}

const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;

export class HeadPoseTemporalDetector {
  private readonly options: Required<HeadPoseOptions>;
  private readonly yawBaseline = new Baseline();
  private readonly pitchBaseline = new Baseline();
  private readonly turn = new Run();
  private readonly bow = new Run();
  private lastValidAt: number | null = null;
  private lastKeyAt: number | null = null;

  constructor(
    private readonly emit: (event: ClientEvent) => void,
    private readonly modelVersion: string,
    options: HeadPoseOptions = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Базовый уровень поворота после калибровки (null — ещё калибруется). */
  get baseline(): number | null {
    return this.yawBaseline.value;
  }

  /** Базовый наклон головы после калибровки (null — калибруется или оценки наклона нет). */
  get pitchBaselineValue(): number | null {
    return this.pitchBaseline.value;
  }

  /** Студент нажал клавишу: хранится только время, без самой клавиши. */
  noteTyping(timestampMs: number): void {
    this.lastKeyAt = timestampMs;
  }

  observe(sample: HeadPoseSample, timestampMs: number): void {
    const { minQuality, minConfidence, maxGapMs, sustainMs } = this.options;
    if (sample.yaw === null || sample.faceCount !== 1 || sample.quality < minQuality || sample.confidence < minConfidence) {
      return;
    }
    if (this.lastValidAt !== null && timestampMs - this.lastValidAt > maxGapMs) {
      this.turn.reset();
      this.bow.reset();
    }
    this.lastValidAt = timestampMs;

    if (this.yawBaseline.value === null) {
      this.yawBaseline.add(sample.yaw, timestampMs, this.options);
    } else {
      const delta = sample.yaw - this.yawBaseline.value;
      if (Math.abs(delta) <= this.options.threshold) this.turn.reset();
      else if (this.turn.extend(delta, timestampMs, sustainMs)) {
        this.send(this.turn, sample, timestampMs, this.options.threshold, {
          yaw_delta: round(this.turn.peak, 3),
          baseline: round(this.yawBaseline.value, 3),
          direction: this.turn.peak > 0 ? "left" : "right",
        });
      }
    }

    // Кадр без оценки наклона (сетка лица не построилась) не подтверждает и не сбрасывает эпизод.
    const pitch = sample.pitch ?? null;
    if (pitch === null) return;
    if (this.pitchBaseline.value === null) {
      this.pitchBaseline.add(pitch, timestampMs, this.options);
      return;
    }
    if (this.bow.lastAt !== null && timestampMs - this.bow.lastAt > maxGapMs) this.bow.reset();
    const down = this.pitchBaseline.value - pitch;
    if (down <= this.options.pitchDownThreshold || this.typing(timestampMs)) this.bow.reset();
    else if (this.bow.extend(down, timestampMs, sustainMs)) {
      this.send(this.bow, sample, timestampMs, this.options.pitchDownThreshold, {
        pitch_delta: -round(this.bow.peak, 1),
        pitch_baseline: round(this.pitchBaseline.value, 1),
        direction: "down",
      });
    }
  }

  private typing(timestampMs: number): boolean {
    return this.lastKeyAt !== null && timestampMs >= this.lastKeyAt && timestampMs - this.lastKeyAt < this.options.typingGraceMs;
  }

  private send(run: Run, sample: HeadPoseSample, timestampMs: number, threshold: number, details: Record<string, unknown>): void {
    const startedAt = run.startedAt ?? timestampMs;
    const strength = Math.min(1, Math.abs(run.peak) / (threshold * 2));
    // Голова повёрнута и опущена одновременно — один эпизод, а не два события подряд.
    if (this.turn.startedAt !== null) this.turn.emitted = true;
    if (this.bow.startedAt !== null) this.bow.emitted = true;
    this.emit({
      event_type: "HEAD_AWAY",
      source: "client_ai",
      started_at: new Date(startedAt).toISOString(),
      ended_at: new Date(timestampMs).toISOString(),
      severity: "low",
      confidence: Math.min(1, sample.confidence * (0.5 + strength / 2)),
      quality_score: sample.quality,
      model_version: `${this.modelVersion}${HEAD_POSE_VERSION_SUFFIX}`,
      payload: { duration_ms: timestampMs - startedAt, ...details },
    });
  }
}
