/**
 * Объекты (ТЗ §13): PHONE_DETECTED / BOOK_PAPER_DETECTED / SECOND_DEVICE_DETECTED / HEADPHONES_DETECTED.
 * Подтверждение: ≥ K кадров ИЛИ ≥ confirmSeconds непрерывного присутствия; IoU-трекинг;
 * confidence = среднее по окну; по одному кадру событие не эмитится никогда.
 */
import type { EventType } from '@proctoring/contracts';
import { boundTracker, type EmissionHandler } from './types';
import type { EpisodeTracker } from './episode';
import type { Detection } from '../objects/nms';
import { iou } from '../objects/nms';
import type { Box } from '../objects/letterbox';
import { clamp01, mean } from '../util/math';

export type ObjectEventType = 'PHONE_DETECTED' | 'BOOK_PAPER_DETECTED' | 'SECOND_DEVICE_DETECTED' | 'HEADPHONES_DETECTED';

/** Класс модели → тип события. */
export const DEFAULT_CLASS_MAP: Readonly<Record<string, ObjectEventType>> = {
  'cell phone': 'PHONE_DETECTED',
  phone: 'PHONE_DETECTED',
  book: 'BOOK_PAPER_DETECTED',
  paper: 'BOOK_PAPER_DETECTED',
  notebook: 'BOOK_PAPER_DETECTED',
  laptop: 'SECOND_DEVICE_DETECTED',
  tv: 'SECOND_DEVICE_DETECTED',
  monitor: 'SECOND_DEVICE_DETECTED',
  tablet: 'SECOND_DEVICE_DETECTED',
  headphones: 'HEADPHONES_DETECTED',
  earphones: 'HEADPHONES_DETECTED',
  earbuds: 'HEADPHONES_DETECTED',
};

export interface ObjectDetectorOptions {
  confirmSeconds: number;
  confirmFrames?: number;
  /** Сколько подряд кадров без объекта допускается внутри эпизода (гистерезис). */
  missFrames?: number;
  releaseMs?: number;
  cooldownMs?: number;
  minScore?: number;
  iouThreshold?: number;
  /** Размер окна усреднения confidence (кадров). */
  windowFrames?: number;
  classMap?: Readonly<Record<string, ObjectEventType>>;
  enabled?: Partial<Record<ObjectEventType, boolean>>;
  emit: EmissionHandler;
  maxSegmentMs?: number;
}

interface Track {
  box: Box;
  scores: number[];
  hits: number;
  misses: number;
  firstSeenMs: number;
  lastSeenMs: number;
  className: string;
}

const ALL_TYPES: ObjectEventType[] = ['PHONE_DETECTED', 'BOOK_PAPER_DETECTED', 'SECOND_DEVICE_DETECTED', 'HEADPHONES_DETECTED'];

export class ObjectDetectorTemporal {
  readonly trackers = new Map<ObjectEventType, EpisodeTracker>();
  private readonly tracks = new Map<ObjectEventType, Track>();
  private readonly classMap: Readonly<Record<string, ObjectEventType>>;
  private readonly minScore: number;
  private readonly iouThreshold: number;
  private readonly missFrames: number;
  private readonly windowFrames: number;
  private readonly enabled: Set<ObjectEventType>;

  constructor(options: ObjectDetectorOptions) {
    this.classMap = options.classMap ?? DEFAULT_CLASS_MAP;
    this.minScore = options.minScore ?? 0.35;
    this.iouThreshold = options.iouThreshold ?? 0.2;
    this.missFrames = options.missFrames ?? 2;
    this.windowFrames = options.windowFrames ?? 10;
    this.enabled = new Set(ALL_TYPES.filter((t) => options.enabled?.[t] !== false));
    for (const type of ALL_TYPES) {
      this.trackers.set(
        type,
        boundTracker(
          { eventType: type as EventType, detector: 'phone_object', emit: options.emit },
          {
            minDurationMs: options.confirmSeconds * 1000,
            minSamples: Math.max(2, options.confirmFrames ?? 3),
            confirmMode: 'or',
            releaseMs: options.releaseMs ?? 1500,
            cooldownMs: options.cooldownMs ?? 2000,
            maxSegmentMs: options.maxSegmentMs,
          },
        ),
      );
    }
  }

  setEnabled(type: ObjectEventType, on: boolean): void {
    if (on) this.enabled.add(type);
    else this.enabled.delete(type);
  }

  /** Кадр детекций (в координатах кадра) + качество кадра. */
  update(detections: readonly Detection[], quality: number, nowMs: number): void {
    const byType = new Map<ObjectEventType, Detection[]>();
    for (const det of detections) {
      if (det.score < this.minScore) continue;
      const type = this.classMap[det.className];
      if (!type || !this.enabled.has(type)) continue;
      const list = byType.get(type) ?? [];
      list.push(det);
      byType.set(type, list);
    }
    for (const type of ALL_TYPES) {
      const tracker = this.trackers.get(type)!;
      if (!this.enabled.has(type)) {
        this.tracks.delete(type);
        tracker.tick(nowMs);
        continue;
      }
      const candidates = byType.get(type) ?? [];
      let track = this.tracks.get(type);
      let matched: Detection | null = null;
      if (candidates.length > 0) {
        if (track) {
          let best = 0;
          for (const c of candidates) {
            const overlap = iou(c.box, track.box);
            if (overlap >= this.iouThreshold && overlap >= best) {
              best = overlap;
              matched = c;
            }
          }
          // Объект сдвинулся сильнее IoU-порога — принимаем лучший по score (телефон в руке двигается быстро).
          if (!matched) matched = candidates.reduce((a, b) => (b.score > a.score ? b : a));
        } else {
          matched = candidates.reduce((a, b) => (b.score > a.score ? b : a));
        }
      }
      if (matched) {
        if (!track) {
          track = { box: matched.box, scores: [], hits: 0, misses: 0, firstSeenMs: nowMs, lastSeenMs: nowMs, className: matched.className };
          this.tracks.set(type, track);
        }
        track.box = matched.box;
        track.className = matched.className;
        track.hits++;
        track.misses = 0;
        track.lastSeenMs = nowMs;
        track.scores.push(matched.score);
        if (track.scores.length > this.windowFrames) track.scores.shift();
        tracker.update(
          true,
          { confidence: clamp01(mean(track.scores)), quality: clamp01(quality), payload: { class: track.className, frames: track.hits, bbox: track.box.map((v) => Math.round(v)) } },
          nowMs,
        );
      } else if (track) {
        track.misses++;
        if (track.misses > this.missFrames) {
          this.tracks.delete(type);
          tracker.update(false, { confidence: 0, quality: clamp01(quality) }, nowMs);
        } else {
          // Кратковременный пропуск — не закрываем эпизод, но и не продлеваем активность.
          tracker.tick(nowMs);
        }
      } else {
        tracker.tick(nowMs);
      }
    }
  }

  tick(nowMs: number): void {
    for (const tracker of this.trackers.values()) tracker.tick(nowMs);
  }

  close(nowMs: number): void {
    for (const tracker of this.trackers.values()) tracker.close(nowMs);
    this.tracks.clear();
  }
}
