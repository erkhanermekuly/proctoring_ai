export interface BufferedMediaChunk {
  startedAt: number;
  endedAt: number;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

export interface EvidenceWindow {
  startedAt: number;
  endedAt: number;
  triggerIds: string[];
}

export type EvidenceCodec = "H264" | "VP9" | "VP8" | "unknown";

export function mergeEvidenceWindows(
  windows: EvidenceWindow[],
  mergeGapMs = 2_000,
): EvidenceWindow[] {
  const ordered = [...windows].sort((left, right) => left.startedAt - right.startedAt);
  const merged: EvidenceWindow[] = [];
  for (const window of ordered) {
    const previous = merged.at(-1);
    if (previous && window.startedAt <= previous.endedAt + mergeGapMs) {
      previous.endedAt = Math.max(previous.endedAt, window.endedAt);
      previous.triggerIds = [...new Set([...previous.triggerIds, ...window.triggerIds])];
    } else {
      merged.push({ ...window, triggerIds: [...window.triggerIds] });
    }
  }
  return merged;
}

/** Предпочтения кодека для MediaRecorder: H.264 (mp4/webm) → VP9 → VP8 → контейнер по умолчанию. */
const RECORDER_MIME_PREFERENCES = [
  "video/mp4;codecs=avc1",
  "video/webm;codecs=h264",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];

export function selectRecorderMimeType(): string | null {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return null;
  }
  return RECORDER_MIME_PREFERENCES.find((mime) => MediaRecorder.isTypeSupported(mime)) ?? null;
}

export function codecFromMimeType(mime: string): EvidenceCodec {
  const codecs = /codecs=("?)([^";]+)\1/i.exec(mime)?.[2]?.toLowerCase() ?? "";
  if (/avc1|h264|h\.264/.test(codecs)) return "H264";
  if (codecs.includes("vp9") || codecs.includes("vp09")) return "VP9";
  if (codecs.includes("vp8")) return "VP8";
  return "unknown";
}

/** Контейнер без параметров кодека — именно его принимает API (`video/webm`, `video/mp4`). */
export function containerFromMimeType(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase() || "video/webm";
}

/**
 * Зашифрованный кольцевой буфер медиа-чанков (ADR-002).
 *
 * MediaRecorder помещает заголовок контейнера (EBML/`moov`) только в первый чанк; после
 * `retentionMs` кольцо его вытесняет, и склеенный Blob становится невоспроизводимым.
 * Поэтому первый чанк хранится как `initSegment`, никогда не вытесняется и при `extract`
 * добавляется в начало, если сам не попал в окно.
 */
export class EncryptedEvidenceRingBuffer {
  private readonly chunks: BufferedMediaChunk[] = [];
  private initSegment: BufferedMediaChunk | null = null;

  constructor(
    private readonly key: CryptoKey,
    private readonly retentionMs = 30_000,
    readonly mimeType = "video/webm",
  ) {}

  static async create(retentionMs = 30_000, mimeType = "video/webm"): Promise<EncryptedEvidenceRingBuffer> {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    return new EncryptedEvidenceRingBuffer(key, retentionMs, mimeType);
  }

  async append(data: ArrayBuffer, startedAt: number, endedAt: number): Promise<void> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.key, data);
    const chunk: BufferedMediaChunk = { startedAt, endedAt, iv, ciphertext };
    this.initSegment ??= chunk;
    this.chunks.push(chunk);
    const cutoff = endedAt - this.retentionMs;
    while (this.chunks[0] && this.chunks[0].endedAt < cutoff) this.chunks.shift();
  }

  async extract(triggerAt: number, preMs = 7_000, postMs = 7_000): Promise<Blob> {
    const selected = this.chunks.filter(
      (chunk) => chunk.endedAt >= triggerAt - preMs && chunk.startedAt <= triggerAt + postMs,
    );
    const parts = this.initSegment && selected[0] !== this.initSegment
      ? [this.initSegment, ...selected]
      : selected;
    const plaintext = await Promise.all(
      parts.map((chunk) =>
        crypto.subtle.decrypt({ name: "AES-GCM", iv: chunk.iv }, this.key, chunk.ciphertext),
      ),
    );
    return new Blob(plaintext, { type: containerFromMimeType(this.mimeType) });
  }

  get size(): number {
    return this.chunks.length;
  }

  get hasInitSegment(): boolean {
    return this.initSegment !== null;
  }

  get codec(): EvidenceCodec {
    return codecFromMimeType(this.mimeType);
  }

  /** Очищает кольцо, сохраняя init-сегмент текущей записи. */
  clear(): void {
    this.chunks.length = 0;
  }

  /** Полный сброс (перед запуском нового MediaRecorder — у него будет свой заголовок). */
  reset(): void {
    this.chunks.length = 0;
    this.initSegment = null;
  }
}

export interface EvidenceRecorderHandle {
  mimeType: string;
  stop(): void;
}

/**
 * Запускает MediaRecorder над `stream` и складывает чанки (`timesliceMs`) в буфер.
 * Тип записи берётся из `buffer.mimeType`, чтобы `extract()` помечал Blob тем же контейнером.
 */
export function startEvidenceRecorder(
  stream: MediaStream,
  buffer: EncryptedEvidenceRingBuffer,
  timesliceMs = 1_000,
): EvidenceRecorderHandle {
  if (typeof MediaRecorder === "undefined") {
    throw new Error("MediaRecorder is not supported in this browser");
  }
  const mimeType = buffer.mimeType;
  const recorder = MediaRecorder.isTypeSupported(mimeType)
    ? new MediaRecorder(stream, { mimeType })
    : new MediaRecorder(stream);
  buffer.reset();
  let chunkStartedAt = Date.now();
  let pending: Promise<void> = Promise.resolve();
  recorder.addEventListener("dataavailable", (event: BlobEvent) => {
    const startedAt = chunkStartedAt;
    const endedAt = Date.now();
    chunkStartedAt = endedAt;
    if (!event.data || event.data.size === 0) return;
    // Порядок чанков важен для контейнера — append выполняется строго последовательно.
    pending = pending
      .then(async () => buffer.append(await event.data.arrayBuffer(), startedAt, endedAt))
      .catch(() => undefined);
  });
  recorder.start(timesliceMs);
  return {
    mimeType: recorder.mimeType || mimeType,
    stop() {
      if (recorder.state !== "inactive") recorder.stop();
    },
  };
}
