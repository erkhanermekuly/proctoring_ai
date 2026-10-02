import { describe, expect, it, vi } from "vitest";
import { VoiceActivityDetector } from "./audioVad";
import { ObjectTemporalDetector } from "./objectTemporal";
describe("Sprint 5 detectors", () => {
  it("does not confirm phone from one frame", () => { const emit = vi.fn();
    const d = new ObjectTemporalDetector(emit, "object-v1", 1200);
    d.observe([{ label: "phone", confidence: .9 }], 1000, .8); d.observe([], 1100, .8);
    d.observe([], 3000, .8); d.observe([{ label: "phone", confidence: .9 }], 3100, .8);
    expect(emit).not.toHaveBeenCalled(); });
  it("confirms a phone when the detector misses a frame", () => { const emit = vi.fn();
    const d = new ObjectTemporalDetector(emit, "object-v1", 1200);
    d.observe([{ label: "phone", confidence: .9 }], 1000, .8); d.observe([], 1700, .8);
    d.observe([{ label: "phone", confidence: .7 }], 2200, .8);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0].event_type).toBe("PHONE_DETECTED");
    expect(emit.mock.calls[0][0].model_version).toBe("object-v1");
    expect(emit.mock.calls[0][0].payload).toEqual({ label: "phone", duration_ms: 1200 });
    // The same episode is one event; a new one starts after the phone is gone longer than the gap.
    d.observe([{ label: "phone", confidence: .9 }], 3000, .8); expect(emit).toHaveBeenCalledTimes(1);
    d.observe([], 5000, .8); d.observe([{ label: "phone", confidence: .9 }], 5100, .8);
    d.observe([{ label: "phone", confidence: .9 }], 6300, .8); expect(emit).toHaveBeenCalledTimes(2); });
  it("requires sustained voice", () => { const emit = vi.fn(); const d = new VoiceActivityDetector(emit);
    d.observe(.08, 100, 1); d.observe(.08, 1099, 1); expect(emit).not.toHaveBeenCalled();
    d.observe(.08, 1100, 1); expect(emit.mock.calls[0][0].event_type).toBe("VOICE_ACTIVITY");
    expect(emit.mock.calls[0][0].model_version).toBe("vad-rms-v1"); });
});
