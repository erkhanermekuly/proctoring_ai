import type { ClientEvent } from "./events";
export interface ObjectObservation { label: "phone" | "book" | "paper"; confidence: number }
export class ObjectTemporalDetector {
  private firstSeen = new Map<string, number>(); private emitted = new Set<string>();
  constructor(private emit: (event: ClientEvent) => void, private modelVersion: string,
    private confirmationMs = 1200, private minimumConfidence = .65) {}
  observe(observations: ObjectObservation[], timestampMs: number, quality: number): void {
    const active = new Map(observations.filter(x => x.confidence >= this.minimumConfidence)
      .map(x => [x.label, x.confidence]));
    for (const label of ["phone", "book", "paper"] as const) {
      const confidence = active.get(label);
      if (confidence === undefined) { this.firstSeen.delete(label); this.emitted.delete(label); continue; }
      const started = this.firstSeen.get(label);
      if (started === undefined) { this.firstSeen.set(label, timestampMs); continue; }
      if (timestampMs - started < this.confirmationMs || this.emitted.has(label)) continue;
      this.emitted.add(label);
      this.emit({ event_type: label === "phone" ? "PHONE_DETECTED" : "BOOK_PAPER_DETECTED",
        source: "client_ai", started_at: new Date(started).toISOString(),
        ended_at: new Date(timestampMs).toISOString(), severity: label === "phone" ? "high" : "medium",
        confidence: confidence * quality, quality_score: quality, model_version: this.modelVersion,
        payload: { label, duration_ms: timestampMs - started } });
    }
  }
}
