/**
 * Полная запись попытки: камера (и микрофон, если он открыт) пишется фрагментами по
 * SEGMENT_MS. Каждый фрагмент — отдельный MediaRecorder, поэтому это самостоятельный файл
 * WebM/MP4 со своим заголовком: проверяющий воспроизводит фрагменты подряд, а потеря одного
 * не портит остальные. Готовый фрагмент ставится в ту же зашифрованную очередь IndexedDB,
 * что и клипы событий (досылка после разрыва связи и после сдачи).
 */
import { toServerIso } from "../proctoring/clock";
import { codecFromMimeType } from "../proctoring/evidenceBuffer";
import { selectRecorderMimeType } from "./proctoringCore";

export const SEGMENT_MS = 60_000;
const AUDIO_BPS = 24_000;
/** Со звуком: контейнер с аудиокодеком (видеоформат без него Chrome не запишет). */
const AV_MIME_PREFERENCES = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/mp4;codecs=avc1,mp4a.40.2", "video/webm", "video/mp4"];

function mimeFor(stream: MediaStream): string | null {
  if (!stream.getAudioTracks().length) return selectRecorderMimeType();
  return AV_MIME_PREFERENCES.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? null;
}

/** Короче этого фрагмент не сохраняется (остановка сразу после поворота). */
const MIN_SEGMENT_MS = 1_000;

export interface RecordedSegment {
  blob: Blob;
  codec: string;
  index: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
}

interface ActiveSegment {
  recorder: MediaRecorder;
  chunks: Blob[];
  index: number;
  startedMs: number;
  done: Promise<void>;
}

export class SessionRecorder {
  private active: ActiveSegment | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | undefined;
  private nextIndex = 0;
  private stream: (() => MediaStream | null) | null = null;
  private stopped = false;

  constructor(
    private readonly videoBps: number,
    private readonly store: (segment: RecordedSegment) => Promise<void>,
  ) {}

  get recording(): boolean {
    return this.active !== null;
  }

  /** Начинает запись; `stream` вызывается перед каждым фрагментом (микрофон мог появиться позже). */
  attach(stream: () => MediaStream | null): void {
    if (this.stopped || typeof MediaRecorder === "undefined") return;
    this.stream = stream;
    if (!this.active) this.startSegment();
  }

  /** Камера потеряна: текущий фрагмент сохраняется, новые не начинаются до attach. */
  async detach(): Promise<void> {
    this.stream = null;
    await this.finishSegment();
  }

  /** Перед сдачей: сохранить то, что записано, и продолжить (если попытка не закончилась). */
  async flush(): Promise<void> {
    await this.finishSegment();
    if (!this.stopped && this.stream) this.startSegment();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stream = null;
    await this.finishSegment();
  }

  private startSegment(): void {
    clearTimeout(this.rotateTimer);
    const source = this.stream?.();
    if (!source || !source.getVideoTracks().some((track) => track.readyState === "live")) return;
    const mimeType = mimeFor(source);
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(source, {
        ...(mimeType ? { mimeType } : {}),
        videoBitsPerSecond: this.videoBps,
        audioBitsPerSecond: AUDIO_BPS,
      });
    } catch {
      return;
    }
    const chunks: Blob[] = [];
    recorder.addEventListener("dataavailable", (event: BlobEvent) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    });
    const done = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve(), { once: true }));
    this.active = { recorder, chunks, index: this.nextIndex++, startedMs: Date.now(), done };
    // Чанки каждые 5 с: при закрытии вкладки теряется не больше нескольких секунд записи.
    recorder.start(5_000);
    this.rotateTimer = setTimeout(() => void this.rotate(), SEGMENT_MS);
  }

  private async rotate(): Promise<void> {
    await this.finishSegment();
    if (!this.stopped && this.stream) this.startSegment();
  }

  private async finishSegment(): Promise<void> {
    clearTimeout(this.rotateTimer);
    const segment = this.active;
    if (!segment) return;
    this.active = null;
    if (segment.recorder.state !== "inactive") {
      try {
        segment.recorder.stop();
      } catch {
        /* already inactive */
      }
      await segment.done;
    }
    const endedMs = Date.now();
    const durationMs = endedMs - segment.startedMs;
    if (!segment.chunks.length || durationMs < MIN_SEGMENT_MS) return;
    const type = segment.recorder.mimeType || segment.chunks[0].type || "video/webm";
    const blob = new Blob(segment.chunks, { type: type.split(";")[0] });
    const codec = codecFromMimeType(type);
    try {
      await this.store({
        blob,
        codec,
        index: segment.index,
        // Серверное время: иначе при сбитых часах ПК фрагмент «после сдачи» отклонялся бы.
        startedAt: toServerIso(segment.startedMs),
        endedAt: toServerIso(endedMs),
        durationMs,
      });
    } catch {
      /* queue unavailable: this segment is lost, the next ones are still recorded */
    }
  }
}
