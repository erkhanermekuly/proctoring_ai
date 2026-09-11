/** SCENE_QUALITY_LOW (technical): плохое освещение / blur / низкий FPS ≥ N секунд. Не повышает риск (ТЗ §15). */
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import type { FrameQuality } from '../vision/quality';
import { clamp01 } from '../util/math';

export interface SceneQualityOptions {
  emit: EmissionHandler;
  lowSeconds?: number;
  scoreThreshold?: number;
  minFps?: number;
  releaseMs?: number;
  maxSegmentMs?: number;
}

export class SceneQualityDetector {
  readonly tracker: EpisodeTracker;
  private readonly threshold: number;
  private readonly minFps: number;
  private last: FrameQuality | null = null;

  constructor(options: SceneQualityOptions) {
    this.threshold = options.scoreThreshold ?? 0.35;
    this.minFps = options.minFps ?? 1.5;
    this.tracker = boundTracker(
      { eventType: 'SCENE_QUALITY_LOW', detector: 'scene_quality', emit: options.emit, severityFor: () => 'low' },
      { minDurationMs: (options.lowSeconds ?? 5) * 1000, releaseMs: options.releaseMs ?? 2000, maxSegmentMs: options.maxSegmentMs },
    );
  }

  get lastQuality(): FrameQuality | null {
    return this.last;
  }

  update(quality: FrameQuality, fps: number, nowMs: number): void {
    this.last = quality;
    const lowQuality = quality.score < this.threshold;
    const lowFps = fps > 0 && fps < this.minFps;
    const active = lowQuality || lowFps;
    const confidence = active ? clamp01(1 - quality.score / this.threshold) * 0.7 + (lowFps ? 0.3 : 0) : 0;
    this.tracker.update(
      active,
      { confidence: clamp01(Math.max(confidence, 0.4)), quality: 1, payload: { lighting: round2(quality.lighting), blur: round2(quality.blur), contrast: round2(quality.contrast), fps: round2(fps), reason: lowFps ? 'low_fps' : quality.lighting < 0.4 ? 'lighting' : 'blur' } },
      nowMs,
    );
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
