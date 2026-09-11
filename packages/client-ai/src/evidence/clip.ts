/**
 * EvidenceRecorder (ТЗ §16): MediaRecorder с timeslice 1000 мс на камеру (+ аудио) и экран,
 * кольцевые буферы, выбор кодека (H.264 → VP9 → VP8), SHA-256, сборка EvidenceClip.
 * Загрузку (presign → PUT → complete) выполняет приложение (см. apps/web proctoringAdapter).
 */
import type { Clock } from '../util/clock';
import { toIso } from '../util/clock';
import { RingBuffer, type AssembledClip } from './ring-buffer';
import type { ChunkStore } from './store';
import { blobToBytes, sha256Hex } from './crypto';

export type EvidenceKind = 'evidence_video' | 'evidence_audio' | 'screen_clip';

export interface EvidenceClip {
  blob: Blob;
  mimeType: string;
  codec: string;
  durationMs: number;
  startedAt: string;
  endedAt: string;
  triggerAt: string;
  preSeconds: number;
  postSeconds: number;
  sha256: string;
  clientEventIds: string[];
  kind: EvidenceKind;
  incidentId: null;
  /** Причины триггера (risk_threshold, high:PHONE_DETECTED, manual:…). */
  reasons: string[];
  clipId: string;
}

export interface MediaRecorderLike {
  state: 'inactive' | 'recording' | 'paused';
  mimeType: string;
  ondataavailable: ((ev: { data: Blob }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export type RecorderFactory = (stream: MediaStream, mimeType: string | undefined, videoBitsPerSecond?: number) => MediaRecorderLike;

export const VIDEO_MIME_CANDIDATES: readonly string[] = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8,opus',
  'video/webm;codecs=vp8',
  'video/webm',
];
/** Кодеки evidence OpenProctorAI (ADR-022): WebM H.264 → VP8 → WebM по умолчанию. */
export const OPENPROCTOR_VIDEO_MIME_CANDIDATES: readonly string[] = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
export const AUDIO_MIME_CANDIDATES: readonly string[] = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/webm', 'audio/ogg;codecs=opus'];

export function codecLabel(mimeType: string): string {
  const m = /codecs=([^;,]+)/i.exec(mimeType);
  const c = (m?.[1] ?? '').toLowerCase();
  if (c.startsWith('avc1') || c.startsWith('h264')) return 'h264';
  if (c.startsWith('vp9')) return 'vp9';
  if (c.startsWith('vp8')) return 'vp8';
  if (c.startsWith('opus')) return 'opus';
  if (c.startsWith('mp4a')) return 'aac';
  if (mimeType.includes('mp4')) return 'h264';
  if (mimeType.includes('webm')) return 'vp8';
  return c || 'unknown';
}

export type TypeSupportFn = (mime: string) => boolean;

export function defaultIsTypeSupported(): TypeSupportFn | null {
  const MR = (globalThis as { MediaRecorder?: { isTypeSupported?: (m: string) => boolean } }).MediaRecorder;
  return MR && typeof MR.isTypeSupported === 'function' ? (m) => MR.isTypeSupported!(m) : null;
}

/** Первый поддерживаемый mime из списка (предпочтение H.264, ТЗ §16). */
export function pickMimeType(candidates: readonly string[], isSupported: TypeSupportFn | null = defaultIsTypeSupported()): { mimeType: string; codec: string } | null {
  if (!isSupported) return null;
  for (const mime of candidates) {
    try {
      if (isSupported(mime)) return { mimeType: mime, codec: codecLabel(mime) };
    } catch {
      /* ignore */
    }
  }
  return null;
}

export interface EvidenceRecorderOptions {
  preSeconds: number;
  postSeconds: number;
  clock: Clock;
  emit: (clip: EvidenceClip) => void;
  onError?: (error: unknown) => void;
  storeFactory: (scope: string) => Promise<ChunkStore>;
  scopePrefix: string;
  timesliceMs?: number;
  mergeGapMs?: number;
  recorderFactory?: RecorderFactory;
  isTypeSupported?: TypeSupportFn | null;
  /** Кандидаты кодека для видео (по умолчанию VIDEO_MIME_CANDIDATES). */
  videoMimeCandidates?: readonly string[];
  /** Битрейт видео MediaRecorder (OpenProctorAI: 900 000). */
  videoBitsPerSecond?: number;
}

interface Track {
  kind: EvidenceKind;
  stream: MediaStream;
  recorder: MediaRecorderLike;
  ring: RingBuffer;
  mimeType: string;
  codec: string;
  lastChunkAt: number | null;
}

function defaultRecorderFactory(stream: MediaStream, mimeType: string | undefined, videoBitsPerSecond?: number): MediaRecorderLike {
  const MR = (globalThis as { MediaRecorder?: new (s: MediaStream, o?: { mimeType?: string; videoBitsPerSecond?: number }) => MediaRecorderLike }).MediaRecorder;
  if (!MR) throw new Error('MediaRecorder недоступен');
  const options = { ...(mimeType ? { mimeType } : {}), ...(videoBitsPerSecond ? { videoBitsPerSecond } : {}) };
  return new MR(stream, Object.keys(options).length ? options : undefined);
}

export class EvidenceRecorder {
  private readonly tracks = new Map<EvidenceKind, Track>();
  private readonly opts: EvidenceRecorderOptions;
  private readonly timesliceMs: number;
  private stopped = false;

  constructor(options: EvidenceRecorderOptions) {
    this.opts = options;
    this.timesliceMs = options.timesliceMs ?? 1000;
  }

  get kinds(): EvidenceKind[] {
    return [...this.tracks.keys()];
  }

  mimeFor(kind: EvidenceKind): { mimeType: string; codec: string } | null {
    const t = this.tracks.get(kind);
    return t ? { mimeType: t.mimeType, codec: t.codec } : null;
  }

  /** Подключает поток: 'evidence_video' — камера (+ аудио), 'screen_clip' — экран, 'evidence_audio' — только микрофон. */
  async attach(kind: EvidenceKind, stream: MediaStream): Promise<boolean> {
    if (this.stopped) return false;
    await this.detach(kind);
    const supported = this.opts.isTypeSupported === undefined ? defaultIsTypeSupported() : this.opts.isTypeSupported;
    const picked = pickMimeType(kind === 'evidence_audio' ? AUDIO_MIME_CANDIDATES : (this.opts.videoMimeCandidates ?? VIDEO_MIME_CANDIDATES), supported);
    let recorder: MediaRecorderLike;
    try {
      recorder = (this.opts.recorderFactory ?? defaultRecorderFactory)(stream, picked?.mimeType, kind === 'evidence_audio' ? undefined : this.opts.videoBitsPerSecond);
    } catch (error) {
      this.opts.onError?.(error);
      return false;
    }
    const mimeType = recorder.mimeType || picked?.mimeType || (kind === 'evidence_audio' ? 'audio/webm' : 'video/webm');
    const store = await this.opts.storeFactory(`${this.opts.scopePrefix}:${kind}`);
    const ring = new RingBuffer({
      preSeconds: this.opts.preSeconds,
      postSeconds: this.opts.postSeconds,
      mergeGapMs: this.opts.mergeGapMs,
      store,
      onClip: (clip) => this.assemble(kind, clip),
      onError: this.opts.onError,
    });
    const track: Track = { kind, stream, recorder, ring, mimeType, codec: codecLabel(mimeType), lastChunkAt: null };
    recorder.ondataavailable = (ev) => void this.onChunk(track, ev.data);
    recorder.onerror = (ev) => this.opts.onError?.(ev);
    this.tracks.set(kind, track);
    try {
      recorder.start(this.timesliceMs);
    } catch (error) {
      this.opts.onError?.(error);
      this.tracks.delete(kind);
      return false;
    }
    return true;
  }

  async detach(kind: EvidenceKind, flush = false): Promise<void> {
    const t = this.tracks.get(kind);
    if (!t) return;
    this.tracks.delete(kind);
    try {
      if (t.recorder.state !== 'inactive') t.recorder.stop();
    } catch {
      /* ignore */
    }
    t.recorder.ondataavailable = null;
    if (flush) await t.ring.flush();
    await t.ring.dispose();
  }

  /** Триггер evidence для всех подключённых потоков. */
  trigger(reason: string, atMs: number = this.opts.clock.nowMs(), clientEventIds: readonly string[] = []): void {
    for (const t of this.tracks.values()) t.ring.trigger(atMs, reason, clientEventIds);
  }

  /** Событие с client_event_id привязывается к текущему (ожидающему) клипу. */
  attachEventId(clientEventId: string): void {
    for (const t of this.tracks.values()) t.ring.pendingClip?.clientEventIds.add(clientEventId);
  }

  get hasPending(): boolean {
    for (const t of this.tracks.values()) if (t.ring.pendingClip) return true;
    return false;
  }

  async tick(nowMs: number = this.opts.clock.nowMs()): Promise<void> {
    for (const t of this.tracks.values()) await t.ring.tick(nowMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const kind of [...this.tracks.keys()]) await this.detach(kind, true);
  }

  private async onChunk(track: Track, blob: Blob): Promise<void> {
    if (!blob || blob.size === 0) return;
    const nowMs = this.opts.clock.nowMs();
    const duration = track.lastChunkAt === null ? this.timesliceMs : Math.min(this.timesliceMs * 3, Math.max(1, nowMs - track.lastChunkAt));
    track.lastChunkAt = nowMs;
    try {
      const bytes = await blobToBytes(blob);
      await track.ring.push(bytes, nowMs - duration, duration);
    } catch (error) {
      this.opts.onError?.(error);
    }
  }

  private async assemble(kind: EvidenceKind, clip: AssembledClip): Promise<void> {
    const track = this.tracks.get(kind);
    const mimeType = track?.mimeType ?? 'video/webm';
    const blob = new Blob(clip.parts as BlobPart[], { type: mimeType });
    const sha256 = await sha256Hex(blob);
    this.opts.emit({
      blob,
      mimeType,
      codec: track?.codec ?? codecLabel(mimeType),
      durationMs: Math.round(clip.durationMs),
      startedAt: toIso(clip.startedAtMs),
      endedAt: toIso(clip.endedAtMs),
      triggerAt: toIso(clip.triggerAtMs),
      preSeconds: clip.preSeconds,
      postSeconds: clip.postSeconds,
      sha256,
      clientEventIds: clip.clientEventIds,
      kind,
      incidentId: null,
      reasons: clip.reasons,
      clipId: clip.id,
    });
  }
}
