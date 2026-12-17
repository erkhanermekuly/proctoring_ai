import type { ClientEvent } from "./events";

/** Простой энергетический VAD (RMS над адаптивным шумовым порогом) с подтверждением по времени. */
export class VoiceActivityDetector {
  private noiseFloor = .01; private voiceStarted: number | null = null; private emitted = false;
  constructor(
    private emit: (event: ClientEvent) => void,
    private modelVersion = "vad-rms-v1",
    private confirmationMs = 1000,
  ) {}
  observe(rms: number, timestampMs: number, quality: number): void {
    const threshold = Math.max(.025, this.noiseFloor * 2.8);
    if (rms < threshold) { this.noiseFloor = this.noiseFloor * .95 + rms * .05;
      this.voiceStarted = null; this.emitted = false; return; }
    this.voiceStarted ??= timestampMs;
    if (this.emitted || timestampMs - this.voiceStarted < this.confirmationMs) return;
    this.emitted = true;
    this.emit({ event_type: "VOICE_ACTIVITY", source: "client_ai",
      started_at: new Date(this.voiceStarted).toISOString(), ended_at: new Date(timestampMs).toISOString(),
      severity: "low", confidence: Math.min(1, (rms / threshold) * quality), quality_score: quality,
      model_version: this.modelVersion,
      payload: { rms, noise_floor: this.noiseFloor, duration_ms: timestampMs - this.voiceStarted } });
  }
}
