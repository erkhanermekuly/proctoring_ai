import type { ClientEvent } from "./events";

export type IdentityProbeDecision = "MATCH" | "MISMATCH" | "UNUSABLE" | "UNAVAILABLE";

export interface IdentityProbeResult {
  decision: IdentityProbeDecision;
  similarity: number | null;
  retryAfterMs?: number;
}

export interface IdentityFrame {
  faceCount: number;
  quality: number;
  timestampMs: number;
}

export interface IdentityMonitorOptions {
  emit: (event: ClientEvent) => void;
  /** Снимок текущего кадра камеры (JPEG) или null, если кадра нет. */
  grabFrame: () => Promise<Blob | null>;
  /** Сверка снимка с эталоном лица на сервере. */
  probe: (frame: Blob) => Promise<IdentityProbeResult>;
  /** Несовпадение продолжается после отправки события: клип evidence продлевается. */
  onActive?: (timestampMs: number) => void;
  onMismatchChange?: (active: boolean) => void;
  minQuality?: number;
}

const MODEL_VERSION = "identity-server-v2";

/** Один запрос в полёте. Возврат лица после пропажи или нескольких лиц
 * запускает сверку на первом пригодном кадре вне обычного ограничения частоты. */
export class IdentityMonitor {
  private busy = false;
  private retryAt = -Infinity;
  private lastProbeAt = -Infinity;
  private sawGap = false;
  private emitted = false;

  constructor(private readonly options: IdentityMonitorOptions) {}

  observe(frame: IdentityFrame): void {
    if (frame.faceCount !== 1 || frame.quality < (this.options.minQuality ?? 0.3)) {
      this.sawGap = true;
      return;
    }
    if (this.busy || frame.timestampMs < this.retryAt) return;
    // Оставляем запас из 120 запросов в минуту для внеочередных сверок.
    if (!this.sawGap && frame.timestampMs - this.lastProbeAt < 600) return;
    this.sawGap = false;
    this.lastProbeAt = frame.timestampMs;
    void this.run(frame.timestampMs);
  }

  private async run(now: number): Promise<void> {
    this.busy = true;
    try {
      const blob = await this.options.grabFrame();
      if (!blob) return;
      const result = await this.options.probe(blob);
      if (result.decision === "UNAVAILABLE") {
        this.retryAt = Date.now() + (result.retryAfterMs ?? 2_000);
        return;
      }
      this.apply(result, now);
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
      return;
    }
    if (result.decision !== "MISMATCH") return;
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
      model_version: MODEL_VERSION,
      payload: { similarity: result.similarity, probes: 1, duration_ms: 0 },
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
