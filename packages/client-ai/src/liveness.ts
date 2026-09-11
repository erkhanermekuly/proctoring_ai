/**
 * Liveness (ТЗ §12): активные челленджи (blink / turn_left / turn_right / look_up / look_down) по
 * blendshapes и yaw/pitch с таймаутом; пассивная проверка (естественная микродинамика, одно лицо).
 * Низкое качество кадра / нет лица / несколько лиц → 'retry' с причиной, а не нарушение.
 */
import type { BlinkState } from './vision/blink';
import type { HeadPose } from './vision/pose';
import { clamp01, median, stddev } from './util/math';

export type ChallengeKind = 'blink' | 'turn_left' | 'turn_right' | 'look_up' | 'look_down' | 'passive';
export type LivenessStatus = 'pending' | 'passed' | 'failed' | 'retry';

export interface LivenessFrame {
  faces: number;
  blink: BlinkState | null;
  pose: HeadPose | null;
  quality: number;
}

export interface LivenessOptions {
  kind: ChallengeKind;
  timeoutMs?: number;
  minQuality?: number;
  yawDeg?: number;
  pitchDeg?: number;
  blinkThreshold?: number;
  /** Знак pitch при взгляде вверх в используемой конвенции (по умолчанию −1). */
  pitchUpSign?: 1 | -1;
  /** Зеркальное превью: «влево» для пользователя = +yaw. */
  mirrored?: boolean;
  passiveFrames?: number;
  passiveWindowMs?: number;
  baselineFrames?: number;
}

export interface LivenessOutcome {
  status: LivenessStatus;
  challenge: ChallengeKind;
  reason: string | null;
  confidence: number;
  quality: number;
  progress: number;
  elapsedMs: number;
}

export function isChallengeKind(v: unknown): v is ChallengeKind {
  return v === 'blink' || v === 'turn_left' || v === 'turn_right' || v === 'look_up' || v === 'look_down' || v === 'passive';
}

export class LivenessChallenge {
  readonly kind: ChallengeKind;
  private readonly opts: Required<LivenessOptions>;
  private startedAt: number | null = null;
  private baselineYaw: number[] = [];
  private baselinePitch: number[] = [];
  private baseline: { yaw: number; pitch: number } | null = null;
  private blinkPhase: 'open' | 'closed' | 'done' = 'open';
  private bestBlink = 0;
  private bestTurn = 0;
  private qualities: number[] = [];
  private bad = { noFace: 0, multiFace: 0, lowQuality: 0 };
  private frames = 0;
  private passive: Array<{ at: number; yaw: number; pitch: number }> = [];
  private passiveBlink = false;
  private done: LivenessOutcome | null = null;

  constructor(options: LivenessOptions) {
    this.kind = options.kind;
    this.opts = {
      kind: options.kind,
      timeoutMs: options.timeoutMs ?? (options.kind === 'passive' ? 6000 : 10_000),
      minQuality: options.minQuality ?? 0.35,
      yawDeg: options.yawDeg ?? 20,
      pitchDeg: options.pitchDeg ?? 15,
      blinkThreshold: options.blinkThreshold ?? 0.5,
      pitchUpSign: options.pitchUpSign ?? -1,
      mirrored: options.mirrored ?? true,
      passiveFrames: options.passiveFrames ?? 12,
      passiveWindowMs: options.passiveWindowMs ?? 3000,
      baselineFrames: options.baselineFrames ?? 3,
    };
  }

  get result(): LivenessOutcome | null {
    return this.done;
  }

  observe(frame: LivenessFrame, nowMs: number): LivenessOutcome {
    if (this.done) return this.done;
    if (this.startedAt === null) this.startedAt = nowMs;
    const elapsed = nowMs - this.startedAt;
    this.frames++;
    const usable = this.classify(frame);
    if (usable) this.qualities.push(frame.quality);
    let outcome: LivenessOutcome | null = null;
    if (usable) outcome = this.kind === 'passive' ? this.observePassive(frame, nowMs, elapsed) : this.observeActive(frame, elapsed);
    if (!outcome && elapsed >= this.opts.timeoutMs) outcome = this.timeout(elapsed);
    if (outcome) {
      this.done = outcome;
      return outcome;
    }
    return this.pending(elapsed);
  }

  private classify(frame: LivenessFrame): boolean {
    if (frame.faces === 0) {
      this.bad.noFace++;
      return false;
    }
    if (frame.faces > 1) {
      this.bad.multiFace++;
      return false;
    }
    if (frame.quality < this.opts.minQuality) {
      this.bad.lowQuality++;
      return false;
    }
    return true;
  }

  private observeActive(frame: LivenessFrame, elapsed: number): LivenessOutcome | null {
    if (this.kind === 'blink') {
      const closed = frame.blink ? frame.blink.closed || frame.blink.score >= this.opts.blinkThreshold : false;
      const score = frame.blink?.score ?? 0;
      if (this.blinkPhase === 'open' && closed) {
        this.blinkPhase = 'closed';
        this.bestBlink = score;
      } else if (this.blinkPhase === 'closed') {
        this.bestBlink = Math.max(this.bestBlink, score);
        if (!closed && score < this.opts.blinkThreshold * 0.6) {
          this.blinkPhase = 'done';
          return this.finish('passed', null, clamp01(0.6 + 0.4 * this.bestBlink), elapsed);
        }
      }
      return null;
    }
    if (!frame.pose) return null;
    if (!this.baseline) {
      this.baselineYaw.push(frame.pose.yaw);
      this.baselinePitch.push(frame.pose.pitch);
      if (this.baselineYaw.length >= this.opts.baselineFrames) this.baseline = { yaw: median(this.baselineYaw), pitch: median(this.baselinePitch) };
      return null;
    }
    let delta = 0;
    let target = 0;
    if (this.kind === 'turn_left' || this.kind === 'turn_right') {
      const dir = (this.kind === 'turn_left' ? -1 : 1) * (this.opts.mirrored ? -1 : 1);
      delta = (frame.pose.yaw - this.baseline.yaw) * dir;
      target = this.opts.yawDeg;
    } else {
      const dir = this.kind === 'look_up' ? this.opts.pitchUpSign : -this.opts.pitchUpSign;
      delta = (frame.pose.pitch - this.baseline.pitch) * dir;
      target = this.opts.pitchDeg;
    }
    this.bestTurn = Math.max(this.bestTurn, delta / target);
    if (delta >= target) return this.finish('passed', null, clamp01(0.6 + 0.4 * Math.min(1, (delta - target) / target)), elapsed);
    return null;
  }

  private observePassive(frame: LivenessFrame, nowMs: number, elapsed: number): LivenessOutcome | null {
    if (frame.pose) this.passive.push({ at: nowMs, yaw: frame.pose.yaw, pitch: frame.pose.pitch });
    if (frame.blink && (frame.blink.closed || frame.blink.score >= this.opts.blinkThreshold)) this.passiveBlink = true;
    while (this.passive.length > 0 && nowMs - this.passive[0].at > this.opts.passiveWindowMs) this.passive.shift();
    if (this.passive.length < this.opts.passiveFrames) return null;
    const motion = Math.max(stddev(this.passive.map((p) => p.yaw)), stddev(this.passive.map((p) => p.pitch)));
    if (motion >= 0.3 || this.passiveBlink) return this.finish('passed', null, clamp01(0.55 + Math.min(0.45, motion / 4 + (this.passiveBlink ? 0.2 : 0))), elapsed);
    if (motion < 0.03 && elapsed >= this.opts.passiveWindowMs) return this.finish('failed', 'no_motion', 0.6, elapsed);
    return null;
  }

  private timeout(elapsed: number): LivenessOutcome {
    const badTotal = this.bad.noFace + this.bad.multiFace + this.bad.lowQuality;
    if (badTotal > this.frames / 2) {
      const reason = this.bad.noFace >= this.bad.multiFace && this.bad.noFace >= this.bad.lowQuality ? 'no_face' : this.bad.multiFace >= this.bad.lowQuality ? 'multiple_faces' : 'low_quality';
      return this.finish('retry', reason, 0, elapsed);
    }
    if (this.kind === 'passive') return this.finish('retry', 'insufficient_frames', 0, elapsed);
    return this.finish('failed', 'timeout', clamp01(0.4 + 0.3 * (1 - Math.min(1, this.bestTurn))), elapsed);
  }

  private finish(status: LivenessStatus, reason: string | null, confidence: number, elapsed: number): LivenessOutcome {
    return { status, challenge: this.kind, reason, confidence, quality: this.meanQuality(), progress: status === 'passed' ? 1 : this.progress(), elapsedMs: elapsed };
  }

  private pending(elapsed: number): LivenessOutcome {
    return { status: 'pending', challenge: this.kind, reason: null, confidence: 0, quality: this.meanQuality(), progress: this.progress(), elapsedMs: elapsed };
  }

  private progress(): number {
    if (this.kind === 'blink') return this.blinkPhase === 'closed' ? 0.5 : 0;
    if (this.kind === 'passive') return clamp01(this.passive.length / this.opts.passiveFrames);
    return clamp01(this.bestTurn);
  }

  private meanQuality(): number {
    if (this.qualities.length === 0) return 0;
    let s = 0;
    for (const q of this.qualities) s += q;
    return clamp01(s / this.qualities.length);
  }
}
