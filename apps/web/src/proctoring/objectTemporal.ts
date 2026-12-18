import type { ClientEvent } from "./events";

export interface ObjectObservation { label: "phone" | "book" | "paper"; confidence: number }

interface Track { firstSeen: number; lastSeen: number; hits: number; peak: number; emitted: boolean }

/**
 * Временное подтверждение предметов (PHONE_DETECTED / BOOK_PAPER_DETECTED): событие — только
 * если телефон виден на двух проверенных кадрах, остальные предметы на трёх и не меньше `confirmationMs`. Одиночный
 * пропуск кадра (детектор мигает на держащемся в руке телефоне) не сбрасывает наблюдение:
 * эпизод заканчивается, только когда предмета нет дольше `gapMs`. Один эпизод — одно событие.
 */
export class ObjectTemporalDetector {
  private tracks = new Map<ObjectObservation["label"], Track>();
  /** Предмет всё ещё в кадре после отправки события: клип evidence продлевается. */
  onActive: ((type: "PHONE_DETECTED" | "BOOK_PAPER_DETECTED", timestampMs: number) => void) | null = null;
  constructor(private emit: (event: ClientEvent) => void, private modelVersion: string,
    private confirmationMs = 1200, private minimumConfidence = .65, private gapMs = 1500,
    private phoneMs = confirmationMs) {}

  observe(observations: ObjectObservation[], timestampMs: number, quality: number): void {
    const active = new Map<ObjectObservation["label"], number>();
    for (const item of observations) {
      if (item.confidence < this.minimumConfidence) continue;
      active.set(item.label, Math.max(active.get(item.label) ?? 0, item.confidence));
    }
    for (const label of ["phone", "book", "paper"] as const) {
      const confidence = active.get(label);
      let track = this.tracks.get(label);
      if (track && timestampMs - track.lastSeen > this.gapMs) {
        this.tracks.delete(label);
        track = undefined;
      }
      if (confidence === undefined) continue;
      if (!track) {
        this.tracks.set(label, { firstSeen: timestampMs, lastSeen: timestampMs, hits: 1, peak: confidence, emitted: false });
        continue;
      }
      track.lastSeen = timestampMs;
      track.hits += 1;
      track.peak = Math.max(track.peak, confidence);
      const eventType = label === "phone" ? "PHONE_DETECTED" : "BOOK_PAPER_DETECTED";
      if (track.emitted) {
        this.onActive?.(eventType, timestampMs);
        continue;
      }
      const phone = label === "phone";
      const duration = timestampMs - track.firstSeen;
      const rapidPhone = phone && this.phoneMs === 0 && duration > 0 && duration <= 1000;
      if (track.hits < (rapidPhone ? 2 : 3) || duration < (phone ? this.phoneMs : this.confirmationMs)) continue;
      track.emitted = true;
      this.emit({ event_type: eventType,
        source: "client_ai", started_at: new Date(track.firstSeen).toISOString(),
        ended_at: new Date(timestampMs).toISOString(), severity: label === "phone" ? "high" : "medium",
        confidence: track.peak * quality, quality_score: quality, model_version: this.modelVersion,
        payload: { label, duration_ms: timestampMs - track.firstSeen } });
    }
  }
}
