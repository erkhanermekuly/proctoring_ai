/**
 * VOICE_ACTIVITY: энергия (RMS dBFS) + zero-crossing + адаптивный порог шума, min duration (ТЗ §13).
 * Вход — Float32Array фреймов из AudioWorklet/ScriptProcessor (audio/capture.ts).
 */
import type { Severity } from '@proctoring/contracts';
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import { analyzeFrame, type AudioFrameFeatures } from '../audio/features';
import { clamp01 } from '../util/math';

export interface VoiceActivityOptions {
  minSpeechSeconds: number;
  emit: EmissionHandler;
  /** Насколько (дБ) сигнал должен превышать шумовой порог. */
  marginDb?: number;
  releaseMs?: number;
  maxSegmentMs?: number;
  /** Абсолютный минимум уровня речи (dBFS); тише — точно не речь. */
  absoluteFloorDb?: number;
  onFrame?: (features: AudioFrameFeatures, speech: boolean, nowMs: number) => void;
}

export class VoiceActivityDetector {
  readonly tracker: EpisodeTracker;
  private noiseFloorDb: number | null = null;
  private readonly marginDb: number;
  private readonly absoluteFloorDb: number;
  private readonly onFrame: VoiceActivityOptions['onFrame'];
  private lastFeatures: AudioFrameFeatures | null = null;
  private lastSpeech = false;
  private speechDbSum = 0;
  private speechFrames = 0;

  constructor(options: VoiceActivityOptions) {
    this.marginDb = options.marginDb ?? 9;
    this.absoluteFloorDb = options.absoluteFloorDb ?? -55;
    this.onFrame = options.onFrame;
    const minMs = options.minSpeechSeconds * 1000;
    this.tracker = boundTracker(
      { eventType: 'VOICE_ACTIVITY', detector: 'voice_activity', emit: options.emit, severityFor: (durationMs): Severity => (durationMs >= Math.max(15_000, minMs * 5) ? 'medium' : 'low') },
      { minDurationMs: minMs, minSamples: 2, releaseMs: options.releaseMs ?? 600, maxSegmentMs: options.maxSegmentMs },
    );
  }

  get noiseFloor(): number | null {
    return this.noiseFloorDb;
  }

  get features(): AudioFrameFeatures | null {
    return this.lastFeatures;
  }

  get speaking(): boolean {
    return this.lastSpeech;
  }

  /** Уровень 0..1 для индикатора микрофона. */
  get level(): number {
    return this.lastFeatures ? clamp01((this.lastFeatures.db + 60) / 60) : 0;
  }

  processFrame(samples: Float32Array, sampleRate: number, nowMs: number): boolean {
    const f = analyzeFrame(samples, sampleRate);
    this.lastFeatures = f;
    if (this.noiseFloorDb === null) this.noiseFloorDb = Math.max(-90, f.db);
    const threshold = Math.max(this.absoluteFloorDb, this.noiseFloorDb + this.marginDb);
    const energetic = f.db > threshold;
    const voiceLike = f.zcr > 0.01 && f.zcr < 0.35 && (f.pitch > 0 || (f.centroid > 150 && f.centroid < 4500));
    const speech = energetic && voiceLike;
    // Адаптивный шумовой порог: быстро вниз, медленно вверх, не учится на речи.
    if (!speech) {
      const alpha = f.db < this.noiseFloorDb ? 0.2 : 0.02;
      this.noiseFloorDb = this.noiseFloorDb + alpha * (f.db - this.noiseFloorDb);
    }
    this.lastSpeech = speech;
    if (speech) {
      this.speechDbSum += f.db;
      this.speechFrames++;
    }
    const confidence = speech ? clamp01(0.5 + (f.db - threshold) / 20) : 0;
    this.tracker.update(
      speech,
      { confidence, quality: 1, payload: { mean_db: round1(this.speechFrames > 0 ? this.speechDbSum / this.speechFrames : f.db), noise_floor_db: round1(this.noiseFloorDb), zcr: Math.round(f.zcr * 1000) / 1000 } },
      nowMs,
    );
    if (this.tracker.state === 'idle') {
      this.speechDbSum = 0;
      this.speechFrames = 0;
    }
    this.onFrame?.(f, speech, nowMs);
    return speech;
  }

  tick(nowMs: number): void {
    this.tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    this.tracker.close(nowMs);
  }
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
