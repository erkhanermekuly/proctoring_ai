/**
 * MULTIPLE_SPEAKERS (опционально, слабый сигнал): бимодальность основного тона / спектрального центроида
 * в окне вокализованных фреймов. Не идентифицирует говорящих, confidence ≤ 0.5.
 */
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import type { AudioFrameFeatures } from '../audio/features';
import { clamp01, mean } from '../util/math';

export interface MultipleSpeakersOptions {
  confirmSeconds: number;
  emit: EmissionHandler;
  windowMs?: number;
  /** Минимальное расстояние между кластерами pitch (Гц). */
  pitchSeparationHz?: number;
  minClusterShare?: number;
  minVoicedFrames?: number;
  maxConfidence?: number;
  releaseMs?: number;
  maxSegmentMs?: number;
}

interface VoicedFrame {
  atMs: number;
  pitch: number;
  centroid: number;
}

export interface BimodalityResult {
  bimodal: boolean;
  separation: number;
  shareLow: number;
  shareHigh: number;
}

/** Двухкластерное (1-D k-means) разбиение pitch: бимодально, если кластеры далеки и оба весомы. */
export function pitchBimodality(pitches: number[], separationHz = 60, minShare = 0.25): BimodalityResult {
  if (pitches.length < 6) return { bimodal: false, separation: 0, shareLow: 0, shareHigh: 0 };
  const sorted = [...pitches].sort((a, b) => a - b);
  let c1 = sorted[Math.floor(sorted.length * 0.25)];
  let c2 = sorted[Math.floor(sorted.length * 0.75)];
  let low: number[] = [];
  let high: number[] = [];
  for (let iter = 0; iter < 10; iter++) {
    low = [];
    high = [];
    for (const p of sorted) (Math.abs(p - c1) <= Math.abs(p - c2) ? low : high).push(p);
    if (low.length === 0 || high.length === 0) break;
    const n1 = mean(low);
    const n2 = mean(high);
    if (Math.abs(n1 - c1) < 0.1 && Math.abs(n2 - c2) < 0.1) break;
    c1 = n1;
    c2 = n2;
  }
  const shareLow = low.length / sorted.length;
  const shareHigh = high.length / sorted.length;
  const separation = Math.abs(c2 - c1);
  return { bimodal: separation >= separationHz && shareLow >= minShare && shareHigh >= minShare, separation, shareLow, shareHigh };
}

export class MultipleSpeakersDetector {
  readonly tracker: EpisodeTracker;
  private readonly frames: VoicedFrame[] = [];
  private readonly windowMs: number;
  private readonly separation: number;
  private readonly minShare: number;
  private readonly minVoiced: number;
  private readonly maxConfidence: number;

  constructor(options: MultipleSpeakersOptions) {
    this.windowMs = options.windowMs ?? 8000;
    this.separation = options.pitchSeparationHz ?? 60;
    this.minShare = options.minClusterShare ?? 0.25;
    this.minVoiced = options.minVoicedFrames ?? 12;
    this.maxConfidence = options.maxConfidence ?? 0.5;
    this.tracker = boundTracker(
      { eventType: 'MULTIPLE_SPEAKERS', detector: 'multiple_speakers', emit: options.emit, severityFor: () => 'medium' },
      { minDurationMs: options.confirmSeconds * 1000, minSamples: 3, releaseMs: options.releaseMs ?? 2000, maxSegmentMs: options.maxSegmentMs },
    );
  }

  observe(features: AudioFrameFeatures, speech: boolean, nowMs: number): void {
    while (this.frames.length > 0 && nowMs - this.frames[0].atMs > this.windowMs) this.frames.shift();
    if (speech && features.pitch > 0) this.frames.push({ atMs: nowMs, pitch: features.pitch, centroid: features.centroid });
    if (!speech) {
      this.tracker.tick(nowMs);
      return;
    }
    if (this.frames.length < this.minVoiced) {
      this.tracker.tick(nowMs);
      return;
    }
    const result = pitchBimodality(this.frames.map((f) => f.pitch), this.separation, this.minShare);
    const confidence = result.bimodal ? Math.min(this.maxConfidence, clamp01(0.2 + result.separation / 300)) : 0;
    this.tracker.update(result.bimodal, { confidence, quality: 0.8, payload: { pitch_separation_hz: Math.round(result.separation), share_low: round2(result.shareLow), share_high: round2(result.shareHigh) } }, nowMs);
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
