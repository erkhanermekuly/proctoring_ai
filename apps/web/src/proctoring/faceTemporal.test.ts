import { describe, expect, it, vi } from "vitest";
import { FaceTemporalDetector } from "./faceTemporal";

describe("face temporal confirmation", () => {
  it("does not confirm a single frame and emits only after threshold", () => {
    const emit = vi.fn();
    const detector = new FaceTemporalDetector(emit, "face-v1", 2000, 1000);
    detector.observe(2, 1000, .9, .8);
    detector.observe(1, 1500, .9, .8);
    expect(emit).not.toHaveBeenCalled();
    detector.observe(0, 2000, .9, .8);
    detector.observe(0, 3999, .9, .8);
    expect(emit).not.toHaveBeenCalled();
    detector.observe(0, 4000, .9, .8);
    expect(emit).toHaveBeenCalledOnce();
    expect(emit.mock.calls[0][0].event_type).toBe("FACE_MISSING");
    expect(emit.mock.calls[0][0].model_version).toBe("face-v1");
    expect(emit.mock.calls[0][0].payload).toEqual({ duration_ms: 2000 });
  });

  it("ignores frames with unusable quality instead of confirming FACE_MISSING", () => {
    const emit = vi.fn();
    const detector = new FaceTemporalDetector(emit, "face-v1", 2000, 1000);
    detector.observe(0, 1000, .9, .05);
    detector.observe(0, 3000, .9, .05);
    detector.observe(0, 5000, .9, .05);
    expect(emit).not.toHaveBeenCalled();
    detector.observe(0, 6000, .9, .8);
    detector.observe(0, 8000, .9, .8);
    expect(emit).toHaveBeenCalledOnce();
    expect(emit.mock.calls[0][0].started_at).toBe(new Date(6000).toISOString());
  });
});
