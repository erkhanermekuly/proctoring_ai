import type { ClientEvent } from "./events";
import { IDENTITY_MIN_QUALITY, usableForIdentity } from "./identity/usable";

export type IdentityProbeDecision = "MATCH" | "MISMATCH" | "UNUSABLE" | "UNAVAILABLE";

export interface IdentityProbeResult {
  decision: IdentityProbeDecision;
  similarity: number | null;
  retryAfterMs?: number;
}

export interface IdentityFrame {
  face?: import("./aiProtocol").FaceGeometry | null;
  screenPose?: import("./screenAttention").ScreenPose;
  faceCount: number;
  quality: number;
  timestampMs: number;
}

export interface IdentityMonitorOptions<Frame = Blob> {
  emit: (event: ClientEvent) => void;
  /**
   * Кадр для сверки или null, если пригодного кадра нет: JPEG для серверной сверки
   * (SERVER_ASSISTED) либо выровненное лицо для сверки на устройстве (LOCAL_ONLY).
   */
  grabFrame: () => Promise<Frame | null>;
  /** Сверка кадра с эталоном лица: на сервере или в локальном воркере. */
  probe: (frame: Frame) => Promise<IdentityProbeResult>;
  /**
   * Сколько пригодных кадров подряд должны не совпасть, прежде чем фиксируется событие
   * (по умолчанию 1). Непригодный кадр и недоступность модели не считаются несовпадением.
   */
  confirmations?: number;
  /** Интервал между плановыми сверками, мс (по умолчанию 600). */
  intervalMs?: number;
  /** Версия модели для события (серверная сверка — `identity-server-v2`). */
  modelVersion?: string;
  /** Несовпадение продолжается после отправки события: клип evidence продлевается. */
  onActive?: (timestampMs: number) => void;
  onMismatchChange?: (active: boolean) => void;
  minQuality?: number;
}

const MODEL_VERSION = "identity-server-v2";

/** Один запрос в полёте. Возврат лица после пропажи или нескольких лиц
 * запускает сверку на первом пригодном кадре вне обычного ограничения частоты. */
export class IdentityMonitor<Frame = Blob> {
  private busy = false;
  private mismatches = 0;
  private generation = 0;
  private retryAt = -Infinity;
  private lastProbeAt = -Infinity;
  private sawGap = false;
  private emitted = false;

  constructor(private readonly options: IdentityMonitorOptions<Frame>) {}

  observe(frame: IdentityFrame): void {
    // A clipped face or strong head rotation is unsuitable for identity comparison.
    // ScreenAttention still processes these frames independently.
    if (!usableForIdentity(frame, this.options.minQuality ?? IDENTITY_MIN_QUALITY)) {
      this.generation++;
      if (this.emitted) this.options.onMismatchChange?.(false);
      this.emitted = false;
      this.mismatches = 0;
      this.sawGap = true;
      return;
    }
    if (this.busy || frame.timestampMs < this.retryAt) return;
    // Оставляем запас из 120 запросов в минуту для внеочередных сверок.
    // Пока несовпадение подтверждается, следующий пригодный кадр сверяется без ожидания.
    const waiting = this.mismatches > 0 && !this.emitted;
    if (!this.sawGap && !waiting && frame.timestampMs - this.lastProbeAt < (this.options.intervalMs ?? 600)) return;
    this.sawGap = false;
    this.lastProbeAt = frame.timestampMs;
    void this.run(frame.timestampMs, this.generation);
  }

  private async run(now: number, generation: number): Promise<void> {
    this.busy = true;
    try {
      const grabbed = await this.options.grabFrame();
      if (!grabbed || generation !== this.generation) return;
      const result = await this.options.probe(grabbed);
      if (result.decision === "UNAVAILABLE") {
        this.retryAt = Date.now() + (result.retryAfterMs ?? 2_000);
        return;
      }
      if (generation === this.generation) this.apply(result, now);
    } catch {
      this.retryAt = Date.now() + 2_000;
    } finally {
      this.busy = false;
    }
  }

  private apply(result: IdentityProbeResult, now: number): void {
    if (result.decision === "MATCH") {
      if (this.emitted) this.options.onMismatchChange?.(false);
      this.emitted = false;
      this.mismatches = 0;
      return;
    }
    // UNUSABLE (темно, лицо отвернуто, кадр смазан) не подтверждает и не отменяет несовпадение.
    if (result.decision !== "MISMATCH") return;
    this.mismatches += 1;
    if (this.mismatches < (this.options.confirmations ?? 1)) return;
    if (this.emitted) {
      this.options.onActive?.(now);
      return;
    }
    this.options.onMismatchChange?.(true);
    this.emitted = true;
    this.options.emit({
      event_type: "IDENTITY_MISMATCH",
      source: "client_ai",
      started_at: new Date(now).toISOString(),
      ended_at: new Date(now).toISOString(),
      severity: "high",
      model_version: this.options.modelVersion ?? MODEL_VERSION,
      payload: { similarity: result.similarity, probes: this.mismatches, duration_ms: 0 },
    });
  }
}

const GRAB_WIDTH = 640;

/** Снимки кадров с видеодорожки камеры (скрытый `<video>`), JPEG до 640 px по ширине. */
export function createFrameGrabber(track: MediaStreamTrack): { grab: () => Promise<Blob | null>; close: () => void } {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  void video.play().catch(() => undefined);
  const canvas = document.createElement("canvas");
  return {
    async grab() {
      if (video.readyState < 2 || video.videoWidth === 0) return null;
      const scale = Math.min(1, GRAB_WIDTH / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    },
    close() {
      video.pause();
      video.srcObject = null;
    },
  };
}
