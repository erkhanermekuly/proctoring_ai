/**
 * Кольцевой буфер evidence (ТЗ §16): хранит последние preSeconds чанков MediaRecorder (timeslice 1 с);
 * при триггере собирается клип [trigger − pre, trigger + post]; соседние триггеры объединяются
 * в один клип (merge gap); чанки после выхода из окна удаляются из хранилища.
 *
 * Чанки MediaRecorder после первого не самодостаточны: первый чанк (заголовок контейнера) хранится
 * отдельно и добавляется в начало каждого клипа.
 */
import type { ChunkStore } from './store';
import { uuid } from '../util/uuid';

export interface RingChunkMeta {
  seq: number;
  /** Начало чанка (мс, часы клиента с поправкой). */
  atMs: number;
  durationMs: number;
  size: number;
}

export interface PendingClip {
  id: string;
  startMs: number;
  endMs: number;
  triggerAtMs: number;
  reasons: string[];
  clientEventIds: Set<string>;
  triggers: number;
}

export interface AssembledClip {
  id: string;
  startedAtMs: number;
  endedAtMs: number;
  triggerAtMs: number;
  /** Фактический pre/post (с) относительно первого триггера. */
  preSeconds: number;
  postSeconds: number;
  reasons: string[];
  clientEventIds: string[];
  parts: Uint8Array[];
  durationMs: number;
  chunkCount: number;
}

export interface RingBufferOptions {
  preSeconds: number;
  postSeconds: number;
  /** Пауза между соседними триггерами, при которой они объединяются (мс). */
  mergeGapMs?: number;
  /** Верхняя граница длины одного клипа (мс) — защита от бесконечного слияния. */
  maxClipMs?: number;
  store: ChunkStore;
  onClip: (clip: AssembledClip) => void | Promise<void>;
  onError?: (error: unknown) => void;
  idFactory?: () => string;
}

export class RingBuffer {
  private readonly chunks: RingChunkMeta[] = [];
  private header: { meta: RingChunkMeta; bytes: Uint8Array } | null = null;
  private pending: PendingClip | null = null;
  private seq = 0;
  private finalizing = false;
  readonly preSeconds: number;
  readonly postSeconds: number;
  private readonly mergeGapMs: number;
  private readonly maxClipMs: number;
  private readonly store: ChunkStore;
  private readonly onClip: RingBufferOptions['onClip'];
  private readonly onError: RingBufferOptions['onError'];
  private readonly idFactory: () => string;
  private readonly finalized: AssembledClip[] = [];

  constructor(options: RingBufferOptions) {
    // OpenProctorAI: 15 с до события и 5 с после (ADR-022); границы — 1…15 и 1…10 с
    this.preSeconds = Math.min(15, Math.max(1, options.preSeconds));
    this.postSeconds = Math.min(10, Math.max(1, options.postSeconds));
    this.mergeGapMs = options.mergeGapMs ?? 3000;
    this.maxClipMs = options.maxClipMs ?? 120_000;
    this.store = options.store;
    this.onClip = options.onClip;
    this.onError = options.onError;
    this.idFactory = options.idFactory ?? uuid;
  }

  get pendingClip(): PendingClip | null {
    return this.pending;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  get hasHeader(): boolean {
    return this.header !== null;
  }

  get bufferedMs(): number {
    if (this.chunks.length === 0) return 0;
    const first = this.chunks[0];
    const last = this.chunks[this.chunks.length - 1];
    return last.atMs + last.durationMs - first.atMs;
  }

  /** Новый чанк MediaRecorder: первый становится заголовком и не участвует в окне. */
  async push(bytes: Uint8Array, atMs: number, durationMs: number): Promise<void> {
    if (bytes.byteLength === 0) return;
    const meta: RingChunkMeta = { seq: this.seq++, atMs, durationMs: Math.max(1, durationMs), size: bytes.byteLength };
    if (!this.header) {
      this.header = { meta, bytes };
      return;
    }
    this.chunks.push(meta);
    try {
      await this.store.put(meta.seq, bytes);
    } catch (error) {
      this.onError?.(error);
    }
  }

  /** Триггер evidence. Возвращает true, если создан новый клип; false — объединён с текущим. */
  trigger(atMs: number, reason: string, clientEventIds: readonly string[] = []): boolean {
    const post = this.postSeconds * 1000;
    if (this.pending && atMs <= this.pending.endMs + this.mergeGapMs && atMs - this.pending.startMs < this.maxClipMs) {
      this.pending.endMs = Math.min(this.pending.startMs + this.maxClipMs, Math.max(this.pending.endMs, atMs + post));
      if (!this.pending.reasons.includes(reason)) this.pending.reasons.push(reason);
      for (const id of clientEventIds) this.pending.clientEventIds.add(id);
      this.pending.triggers++;
      return false;
    }
    this.pending = {
      id: this.idFactory(),
      startMs: atMs - this.preSeconds * 1000,
      endMs: atMs + post,
      triggerAtMs: atMs,
      reasons: [reason],
      clientEventIds: new Set(clientEventIds),
      triggers: 1,
    };
    return true;
  }

  /** Периодический вызов (≈1 с): финализация готовых клипов и вытеснение старых чанков. */
  async tick(nowMs: number): Promise<void> {
    if (this.pending && !this.finalizing && nowMs >= this.pending.endMs + this.mergeGapMs) {
      await this.finalizePending();
    }
    await this.evict(nowMs);
  }

  /** Немедленная финализация (stop движка): клип обрезается по имеющимся чанкам. */
  async flush(): Promise<void> {
    if (this.pending && !this.finalizing) await this.finalizePending();
  }

  async dispose(): Promise<void> {
    this.pending = null;
    this.chunks.length = 0;
    this.header = null;
    await this.store.clear().catch(() => undefined);
  }

  private async finalizePending(): Promise<void> {
    const clip = this.pending;
    if (!clip) return;
    this.finalizing = true;
    this.pending = null;
    try {
      const selected = this.chunks.filter((c) => c.atMs + c.durationMs > clip.startMs && c.atMs < clip.endMs);
      if (selected.length === 0) return;
      const parts: Uint8Array[] = [];
      if (this.header) parts.push(this.header.bytes);
      for (const meta of selected) {
        const bytes = await this.store.get(meta.seq);
        if (bytes) parts.push(bytes);
      }
      const first = selected[0];
      const last = selected[selected.length - 1];
      const startedAtMs = Math.max(first.atMs, clip.startMs - first.durationMs);
      const endedAtMs = Math.min(last.atMs + last.durationMs, clip.endMs + last.durationMs);
      const assembled: AssembledClip = {
        id: clip.id,
        startedAtMs,
        endedAtMs,
        triggerAtMs: clip.triggerAtMs,
        preSeconds: Math.max(0, Math.round((clip.triggerAtMs - startedAtMs) / 100) / 10),
        postSeconds: Math.max(0, Math.round((endedAtMs - clip.triggerAtMs) / 100) / 10),
        reasons: clip.reasons,
        clientEventIds: [...clip.clientEventIds],
        parts,
        durationMs: Math.max(0, endedAtMs - startedAtMs),
        chunkCount: selected.length,
      };
      this.finalized.push(assembled);
      await this.onClip(assembled);
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.finalizing = false;
    }
  }

  private async evict(nowMs: number): Promise<void> {
    const keepFrom = Math.min(nowMs - this.preSeconds * 1000 - 1500, this.pending ? this.pending.startMs : Infinity);
    const drop: number[] = [];
    while (this.chunks.length > 0 && this.chunks[0].atMs + this.chunks[0].durationMs < keepFrom) drop.push(this.chunks.shift()!.seq);
    if (drop.length > 0) {
      try {
        await this.store.delete(drop);
      } catch (error) {
        this.onError?.(error);
      }
    }
  }
}
