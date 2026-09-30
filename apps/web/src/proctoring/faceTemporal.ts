import type { ClientEvent } from "./events";

/**
 * Временное подтверждение наблюдений детектора лиц: одиночный кадр не создаёт событие,
 * FACE_MISSING/MULTIPLE_FACES отправляются только после `missingMs`/`multipleMs`
 * непрерывного наблюдения. Кадры с качеством ниже `minQuality` (темно/пересвет) не
 * учитываются вовсе: они не подтверждают и не сбрасывают состояние.
 */
export class FaceTemporalDetector {
  private states = new Map<string, number>();
  constructor(
    private emit: (event: ClientEvent) => void,
    private modelVersion: string,
    private missingMs = 2000,
    private multipleMs = 1000,
    private minQuality = 0.15,
  ) {}

  observe(faceCount: number, timestampMs: number, confidence: number, quality: number): void {
    if (quality < this.minQuality) return;
    this.confirm("FACE_MISSING", faceCount === 0, timestampMs, this.missingMs, "medium", confidence, quality);
    this.confirm("MULTIPLE_FACES", faceCount >= 2, timestampMs, this.multipleMs, "high", confidence, quality);
  }

  private confirm(type: "FACE_MISSING" | "MULTIPLE_FACES", active: boolean, now: number,
    threshold: number, severity: "medium" | "high", confidence: number, quality: number): void {
    if (!active) { this.states.delete(type); return; }
    const started = this.states.get(type);
    if (started === undefined) { this.states.set(type, now); return; }
    if (started >= 0 && now - started >= threshold) {
      this.states.set(type, -1);
      this.emit({ event_type: type, source: "client_ai", started_at: new Date(started).toISOString(),
        ended_at: new Date(now).toISOString(), severity, confidence, quality_score: quality,
        model_version: this.modelVersion, payload: { duration_ms: now - started } });
    }
  }
}
