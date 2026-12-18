import { describe, expect, it, vi } from "vitest";

import { IdentityMonitor, type IdentityProbeDecision } from "./identityMonitor";

function setup(decisions: IdentityProbeDecision[]) {
  const emit = vi.fn();
  const probe = vi.fn(async () => ({ decision: decisions.shift() ?? "MATCH", similarity: 0.1 }));
  const onMismatchChange = vi.fn();
  const monitor = new IdentityMonitor({ emit, probe, onMismatchChange, grabFrame: async () => new Blob(["x"]) });
  const frame = (at: number, faceCount = 1) => {
    monitor.observe({ faceCount, quality: 1, timestampMs: at });
    return new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { emit, probe, frame, onMismatchChange };
}

describe("identity monitor", () => {
  it("discards a pending mismatch during a tilt and checks again on return", async () => {
    const emit = vi.fn();
    const probe = vi.fn(async () => ({ decision: "MISMATCH" as const, similarity: 0.1 }));
    const monitor = new IdentityMonitor({ emit, probe, grabFrame: async () => new Blob(["x"]) });
    const frame = { faceCount: 1, quality: 1, timestampMs: 0 };
    monitor.observe(frame);
    await Promise.resolve();
    monitor.observe({ ...frame, timestampMs: 100, screenPose: { pitch: 30, yaw: 0, eyesAway: false } });
    await Promise.resolve();
    expect(emit).not.toHaveBeenCalled();
    monitor.observe({ ...frame, timestampMs: 200 });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("emits IDENTITY_MISMATCH on the first mismatch without duplicates", async () => {
    const { emit, frame } = setup(["MISMATCH", "MISMATCH", "MISMATCH"]);
    await frame(0);
    expect(emit.mock.calls[0][0].payload).toMatchObject({ probes: 1, duration_ms: 0 });
    await frame(600);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({ event_type: "IDENTITY_MISMATCH", source: "client_ai" });
    await frame(8_000);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("a match clears the suspicion", async () => {
    const { emit, frame, onMismatchChange } = setup(["MISMATCH", "MATCH", "MISMATCH"]);
    await frame(0);
    await frame(600);
    await frame(1200);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(onMismatchChange.mock.calls).toEqual([[true], [false], [true]]);
  });

  it("probes right after someone else steps into an empty frame", async () => {
    const { probe, frame } = setup(["MATCH", "MISMATCH"]);
    await frame(0);
    await frame(100, 0);
    await frame(200);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("does not probe frames without exactly one usable face", async () => {
    const { probe, frame } = setup([]);
    await frame(0, 2);
    await frame(1_000, 0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("honors server backpressure even when a face returns", async () => {
    const emit = vi.fn();
    const probe = vi.fn(async () => ({ decision: "UNAVAILABLE" as const, similarity: null, retryAfterMs: 5_000 }));
    const monitor = new IdentityMonitor({ emit, probe, grabFrame: async () => new Blob(["x"]) });
    const start = Date.now();
    monitor.observe({ timestampMs: start, faceCount: 1, quality: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    monitor.observe({ timestampMs: start + 1_000, faceCount: 0, quality: 1 });
    monitor.observe({ timestampMs: start + 2_000, faceCount: 1, quality: 1 });
    expect(probe).toHaveBeenCalledOnce();
    monitor.observe({ timestampMs: Date.now() + 5_001, faceCount: 1, quality: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(probe).toHaveBeenCalledTimes(2);
    expect(emit).not.toHaveBeenCalled();
  });

  it("resumes checks after a temporary outage", async () => {
    const { emit, frame } = setup(["UNAVAILABLE", "MISMATCH", "MISMATCH"]);
    await frame(0);
    await frame(Date.now() + 2_100);
    await frame(Date.now() + 3_000);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
