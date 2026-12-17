import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { analyseSamples, audioQuality, startAudioMonitor, type AudioContextLike } from "./audioMonitor";
import type { ClientEvent } from "./events";

function fakeStream(muted = false): MediaStream {
  return {
    getAudioTracks: () => [{ readyState: "live", muted }],
  } as unknown as MediaStream;
}

function fakeContext(sampleProvider: () => number, state = "running") {
  const disconnect = vi.fn();
  const context: AudioContextLike & { closed: boolean } = {
    state,
    closed: false,
    createAnalyser: () => ({
      fftSize: 0,
      getFloatTimeDomainData(array: Float32Array) {
        array.fill(sampleProvider());
      },
      disconnect,
    }),
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect }),
    async resume() {
      context.state = "running";
    },
    async close() {
      context.closed = true;
    },
  };
  return context;
}

describe("audio analysis", () => {
  it("computes RMS and clipping ratio", () => {
    expect(analyseSamples([])).toEqual({ rms: 0, clipped: 0 });
    expect(analyseSamples([0.5, -0.5, 0.5, -0.5]).rms).toBeCloseTo(0.5);
    expect(analyseSamples([1, 1, 0, 0]).clipped).toBe(0.5);
    expect(audioQuality(0)).toBe(1);
    expect(audioQuality(0.05)).toBeCloseTo(0.5);
    expect(audioQuality(1)).toBe(0.2);
  });
});

describe("audio monitor", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("emits VOICE_ACTIVITY only after sustained speech and never records audio", () => {
    const emit = vi.fn<(event: ClientEvent) => void>();
    let amplitude = 0.005;
    let clock = 0;
    const monitor = startAudioMonitor(fakeStream(), emit, {
      intervalMs: 100,
      createContext: () => fakeContext(() => amplitude),
      now: () => clock,
    });
    for (let step = 0; step < 10; step += 1) {
      clock += 100;
      vi.advanceTimersByTime(100);
    }
    expect(emit).not.toHaveBeenCalled();
    amplitude = 0.2;
    // Первое громкое измерение фиксирует начало речи; подтверждение — через 1000 мс после него.
    for (let step = 0; step < 10; step += 1) {
      clock += 100;
      vi.advanceTimersByTime(100);
    }
    expect(emit).not.toHaveBeenCalled();
    clock += 100;
    vi.advanceTimersByTime(100);
    expect(emit).toHaveBeenCalledOnce();
    const event = emit.mock.calls[0][0];
    expect(event.event_type).toBe("VOICE_ACTIVITY");
    expect(event.source).toBe("client_ai");
    expect(event.model_version).toBe("vad-rms-v1");
    expect(event.payload).not.toHaveProperty("samples");
    expect(monitor.level).toBeCloseTo(0.2);
    // Continuous speech is reported once until the signal drops.
    for (let step = 0; step < 20; step += 1) {
      clock += 100;
      vi.advanceTimersByTime(100);
    }
    expect(emit).toHaveBeenCalledOnce();
    monitor.stop();
    clock += 100;
    vi.advanceTimersByTime(500);
    expect(emit).toHaveBeenCalledOnce();
  });

  it("skips muted tracks and suspended contexts, resumes on gesture", async () => {
    const emit = vi.fn();
    const context = fakeContext(() => 0.5, "suspended");
    const monitor = startAudioMonitor(fakeStream(true), emit, {
      intervalMs: 100,
      createContext: () => context,
    });
    vi.advanceTimersByTime(3_000);
    expect(emit).not.toHaveBeenCalled();
    await monitor.resume();
    expect(context.state).toBe("running");
    monitor.stop();
    expect(context.closed).toBe(true);
  });

  it("degrades gracefully without Web Audio", () => {
    const emit = vi.fn();
    const monitor = startAudioMonitor(fakeStream(), emit, {
      createContext: () => {
        throw new Error("no AudioContext");
      },
    });
    vi.advanceTimersByTime(1_000);
    expect(emit).not.toHaveBeenCalled();
    expect(monitor.level).toBe(0);
    monitor.stop();
  });
});
