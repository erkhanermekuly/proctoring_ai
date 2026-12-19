import { api as pilotRequest } from "../api";
/**
 * Событийная запись evidence попытки (ТЗ §16): зашифрованный кольцевой буфер над видеопотоком
 * камеры, клипы вокруг триггеров (с объединением близких), очередь загрузки и досылка после
 * остановки. Триггеры — клиентские id событий, серверный id подставляется при загрузке (B8).
 */
import { toServerIso } from "../proctoring/clock";
import type { EvidenceWindow } from "../proctoring/evidenceBuffer";
import { EvidenceCapture } from "../proctoring/evidenceCapture";
import { settleWithin } from "../proctoring/net";
import { drainEvidence, uploadAccepted, uploadEvidence } from "./evidenceUploader";
import {
  EncryptedEvidenceRingBuffer,
  EvidenceUploadQueue,
  flushEvents,
  selectRecorderMimeType,
  startEvidenceRecorder,
  type EvidenceRecorderHandle,
} from "./proctoringCore";
import { SessionRecorder, type RecordedSegment } from "./sessionRecording";
import { uuid } from "./uuid";

// Клип: 10 с до события, сам эпизод (окно продлевается, пока детектор видит нарушение) и 7 с
// после; кольцо хранит последние 60 с, поэтому один клип — не длиннее 55 с.
const EVIDENCE_PRE_MS = 10_000;
const EVIDENCE_POST_MS = 7_000;
const RING_BUFFER_MS = 60_000;
const MAX_CLIP_MS = 55_000;
const FLUSH_BUDGET_MS = 8_000;
const FLUSH_UPLOAD_MS = 5_000;

export class EvidenceSession {
  private buffer: EncryptedEvidenceRingBuffer | null = null;
  private recorder: EvidenceRecorderHandle | null = null;
  private readonly uploads = new EvidenceUploadQueue();
  private readonly capture: EvidenceCapture;
  private stopped = false;
  /** Полная запись попытки (policy: full_recording); null — выключена. */
  private fullRecorder: SessionRecorder | null = null;

  constructor(private readonly sessionId: string) {
    this.capture = new EvidenceCapture({
      preMs: EVIDENCE_PRE_MS,
      postMs: EVIDENCE_POST_MS,
      maxClipMs: MAX_CLIP_MS,
      getBuffer: () => this.buffer,
      onFailure: (item, reason) => {
        if (import.meta.env.VITE_DEV_INSTANCE !== "true") return;
        void pilotRequest("/studies/technical", { method: "POST", body: JSON.stringify({
          session_id: sessionId, reason, event_id: item.triggerIds[0], idempotency_key: uuid(), expected_version: 0,
        }) }).catch(() => undefined);
      },
      store: (window, blob, codec, types) => this.store(window, blob, codec, types),
    });
  }

  /**
   * Включает полную запись попытки фрагментами; `stream` собирает текущие дорожки камеры и
   * микрофона (вызывается перед каждым фрагментом). Повторный вызов только перезапускает поток.
   */
  enableFullRecording(videoBps: number, stream: () => MediaStream | null): void {
    if (this.stopped) return;
    this.fullRecorder ??= new SessionRecorder(videoBps, (segment) => this.storeSegment(segment));
    this.fullRecorder.attach(stream);
  }

  /** Запускает запись над потоком камеры; `isCurrent` — поток всё ещё актуален (не остановлен). */
  async attach(stream: MediaStream, isCurrent: () => boolean): Promise<void> {
    try {
      const mimeType = selectRecorderMimeType();
      if (!mimeType) return;
      const buffer = await EncryptedEvidenceRingBuffer.create(RING_BUFFER_MS, mimeType);
      if (this.stopped || !isCurrent()) return;
      this.buffer = buffer;
      this.recorder = startEvidenceRecorder(stream, buffer);
    } catch {
      this.buffer = null;
      this.recorder = null;
    }
  }

  /** Камера потеряна или переподключается: клипы сохраняются с тем, что уже записано. */
  detach(): Promise<void> {
    void this.fullRecorder?.detach();
    this.stopRecorder();
    const finalizing = this.capture.finalize(true);
    this.buffer?.reset();
    this.buffer = null;
    return finalizing;
  }

  /** Запись идёт (кольцо и MediaRecorder активны). */
  get recording(): boolean {
    return this.recorder !== null;
  }

  trigger(triggerId: string, eventType: string): void {
    if (!this.stopped) this.capture.trigger(triggerId, eventType);
  }

  /** Эпизод этого события всё ещё длится в момент `at`: клип продлевается (не длиннее кольца). */
  extend(eventType: string, at: number): void {
    if (!this.stopped) this.capture.extend(eventType, at + EVIDENCE_POST_MS);
  }

  /** Перед сдачей: клипы последних секунд, очередь событий и загрузка клипов (best effort). */
  async flushForSubmit(): Promise<void> {
    if (this.stopped) return;
    const work = (async () => {
      await this.capture.finalize(true);
      await this.fullRecorder?.flush();
      await flushEvents(this.sessionId).catch(() => undefined);
      await settleWithin(this.uploads.flush(uploadEvidence, undefined, uploadAccepted), FLUSH_UPLOAD_MS);
    })();
    await settleWithin(work, FLUSH_BUDGET_MS);
  }

  async flushUploads(): Promise<void> {
    if (this.stopped || !navigator.onLine) return;
    try {
      await this.uploads.flush(uploadEvidence, undefined, uploadAccepted);
    } catch {
      /* retried by the next timer tick */
    }
  }

  /** Освобождает запись; клипы, ждавшие «после»-контекста, сохраняются и досылаются. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const finalizing = Promise.all([this.capture.finalize(true), this.fullRecorder?.stop()]);
    this.capture.stop();
    this.stopRecorder();
    this.buffer?.reset();
    this.buffer = null;
    void finalizing.finally(() => drainEvidence(this.sessionId, this.uploads));
  }

  private stopRecorder(): void {
    try {
      this.recorder?.stop();
    } catch {
      /* recorder may already be inactive */
    }
    this.recorder = null;
  }

  private async storeSegment(segment: RecordedSegment): Promise<void> {
    await this.uploads.enqueue({
      id: uuid(),
      sessionId: this.sessionId,
      payload: segment.blob,
      contentType: segment.blob.type || "video/webm",
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      triggerIds: [],
      metadata: { kind: "RECORDING", codec: segment.codec, segment_index: segment.index, duration_ms: segment.durationMs },
    });
    void this.flushUploads();
  }

  private async store(window: EvidenceWindow, blob: Blob, codec: string, eventTypes: string[]): Promise<void> {
    await this.uploads.enqueue({
      id: uuid(),
      sessionId: this.sessionId,
      payload: blob,
      contentType: blob.type || "video/webm",
      // Серверное время: иначе при сбитых часах ПК клип «после сдачи» отклонялся бы.
      startedAt: toServerIso(window.startedAt),
      endedAt: toServerIso(window.endedAt),
      triggerIds: window.triggerIds,
      metadata: { codec, event_types: eventTypes },
    });
    void this.flushUploads();
  }
}
