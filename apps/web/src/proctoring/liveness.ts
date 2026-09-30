/**
 * Проверка личности (ТЗ §12): контроль качества кадра и активный liveness («повернуть
 * голову»). Всё локально, решение принимает человек. Плохое качество — повод повторить,
 * а не нарушение; после неудачных попыток студент продолжает без liveness (с пометкой).
 */
import { yawProxy, type FaceGeometry } from "./aiProtocol";
import { median } from "./headPoseTemporal";

export type FrameIssue = "NO_FACE" | "MULTIPLE_FACES" | "TOO_DARK" | "TOO_FAR" | "LOW_CONFIDENCE";

export interface FrameSample {
  faceCount: number;
  quality: number;
  confidence: number;
  face?: FaceGeometry | null;
}

export interface FrameAssessment {
  ok: boolean;
  issue: FrameIssue | null;
}

export const QUALITY_THRESHOLD = 0.45;
export const CONFIDENCE_THRESHOLD = 0.6;
/** Лицо занимает хотя бы такую долю ширины кадра. */
export const MIN_FACE_WIDTH = 0.12;

/** Ровно одно лицо, достаточно света и уверенности, лицо не слишком далеко. */
export function assessFrame(sample: FrameSample): FrameAssessment {
  if (sample.faceCount === 0) return { ok: false, issue: "NO_FACE" };
  if (sample.faceCount > 1) return { ok: false, issue: "MULTIPLE_FACES" };
  if (sample.quality < QUALITY_THRESHOLD) return { ok: false, issue: "TOO_DARK" };
  const confidence = sample.face?.score ?? sample.confidence;
  if (confidence < CONFIDENCE_THRESHOLD) return { ok: false, issue: "LOW_CONFIDENCE" };
  if (sample.face && sample.face.box.width < MIN_FACE_WIDTH) return { ok: false, issue: "TOO_FAR" };
  return { ok: true, issue: null };
}

export type ChallengeState = "idle" | "running" | "passed" | "timeout";

export interface LivenessOptions {
  /** Отклонение прокси-рыскания от исходного положения в каждую сторону. */
  threshold?: number;
  timeoutMs?: number;
  /** Сколько первых пригодных кадров задают исходное положение головы. */
  baselineFrames?: number;
}

export const LIVENESS_CHALLENGE = "turn-head-left-right";

/**
 * Активный liveness: повернуть голову в одну сторону, затем в другую (порядок не важен —
 * зеркальное изображение не должно путать студента). Кадры без ровно одного лица пропускаются.
 */
export class LivenessChallenge {
  private readonly threshold: number;
  private readonly timeoutMs: number;
  private readonly baselineFrames: number;
  private startedAt: number | null = null;
  private baselineSamples: number[] = [];
  private baseline: number | null = null;
  private minDelta = 0;
  private maxDelta = 0;
  private currentState: ChallengeState = "idle";

  constructor(options: LivenessOptions = {}) {
    this.threshold = options.threshold ?? 0.18;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.baselineFrames = options.baselineFrames ?? 4;
  }

  get state(): ChallengeState {
    return this.currentState;
  }

  /** Доля выполнения по каждой стороне (для индикатора): [влево, вправо] ∈ [0; 1]. */
  get progress(): [number, number] {
    return [Math.min(1, this.maxDelta / this.threshold), Math.min(1, -this.minDelta / this.threshold)];
  }

  start(now: number): void {
    this.startedAt = now;
    this.baselineSamples = [];
    this.baseline = null;
    this.minDelta = 0;
    this.maxDelta = 0;
    this.currentState = "running";
  }

  elapsed(now: number): number {
    return this.startedAt === null ? 0 : now - this.startedAt;
  }

  observe(sample: FrameSample, now: number): ChallengeState {
    if (this.currentState !== "running" || this.startedAt === null) return this.currentState;
    if (now - this.startedAt > this.timeoutMs) {
      this.currentState = "timeout";
      return this.currentState;
    }
    const yaw = sample.faceCount === 1 ? yawProxy(sample.face) : null;
    if (yaw === null) return this.currentState;
    if (this.baseline === null) {
      this.baselineSamples.push(yaw);
      if (this.baselineSamples.length >= this.baselineFrames) this.baseline = median(this.baselineSamples);
      return this.currentState;
    }
    const delta = yaw - this.baseline;
    this.minDelta = Math.min(this.minDelta, delta);
    this.maxDelta = Math.max(this.maxDelta, delta);
    if (this.maxDelta >= this.threshold && -this.minDelta >= this.threshold) this.currentState = "passed";
    return this.currentState;
  }
}

/** base64url JSON для заголовка X-Identity-Details (без паддинга, UTF-8). */
export function encodeDetails(details: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(details));
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
