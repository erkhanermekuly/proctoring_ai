import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("./frames.worklet.js?worker&url", () => ({ default: "/frames.js" }));

import type { ClientEvent } from "../events";
import type { VoiceWorkerRequest, VoiceWorkerResponse } from "./voice.worker";
import { VoiceEngine } from "./voiceEngine";
import { VOICE_BATCH_FRAMES, VOICE_FRAME, VOICE_MODEL, VOICE_SAMPLE_RATE } from "./voiceModel";
import { startVoiceMonitor } from "./voiceMonitor";

class FakeWorker extends EventTarget {
  sent: VoiceWorkerRequest[] = [];
  terminate = vi.fn();
  postMessage(message: VoiceWorkerRequest): void {
    this.sent.push(message);
  }
  answer(data: VoiceWorkerResponse): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function setup(track: { readyState: string; muted: boolean } = { readyState: "live", muted: false }) {
  const worker = new FakeWorker();
  const events: ClientEvent[] = [];
  const source = { resume: vi.fn(async () => undefined), stop: vi.fn() };
  let feed: (samples: Float32Array) => void = () => undefined;
  let clock = 1_000_000;
  const monitor = startVoiceMonitor({ getAudioTracks: () => [track] } as unknown as MediaStream, {
    emit: (event) => events.push(event),
    createWorker: () => worker as unknown as Worker,
    openFrames: async (_stream, onFrames) => {
      feed = onFrames;
      return source;
    },
    now: () => clock,
  });
  const batch = () => {
    clock += 128;
    feed(new Float32Array(VOICE_FRAME * VOICE_BATCH_FRAMES));
    return clock;
  };
  return { worker, events, source, monitor, batch };
}

describe("voice monitor", () => {
  it("opens the microphone analysis only when the model is ready and sends events, never sound", async () => {
    const { worker, events, source, monitor, batch } = setup();
    expect(worker.sent).toEqual([{ type: "init" }]);
    batch();
    expect(worker.sent).toHaveLength(1);
    worker.answer({ type: "ready" });
    await Promise.resolve();
    await Promise.resolve();
    // The model may be ready only after the "start exam" gesture: the sound is switched on at once.
    expect(source.resume).toHaveBeenCalledOnce();
    for (let step = 0; step < 30; step += 1) {
      const endedAt = batch();
      monitor.observeMouth(0.004, endedAt - 60);
      worker.answer({ type: "speech", probabilities: [0.9, 0.95, 0.97, 0.99], endedAt });
    }
    expect(worker.sent).toHaveLength(31);
    expect(events.map((event) => event.event_type)).toEqual(["MULTIPLE_SPEAKERS"]);
    expect(JSON.stringify(events)).not.toContain("samples\":[");
    await monitor.resume();
    expect(source.resume).toHaveBeenCalledTimes(2);
    monitor.stop();
    expect(source.stop).toHaveBeenCalledOnce();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("does not analyse a muted microphone", async () => {
    const track = { readyState: "live", muted: true };
    const { worker, batch } = setup(track);
    worker.answer({ type: "ready" });
    await Promise.resolve();
    batch();
    expect(worker.sent).toHaveLength(1);
  });

  it("goes silent when the model is unavailable: no events, no errors", () => {
    const { worker, events, monitor } = setup();
    worker.answer({ type: "unavailable", reason: "MODEL_FETCH_FAILED" });
    expect(worker.terminate).toHaveBeenCalledOnce();
    monitor.observeMouth(0.004, 1);
    monitor.reset();
    monitor.stop();
    expect(events).toEqual([]);
  });
});

describe("speech model", () => {
  const file = readFileSync(join(__dirname, "..", "..", "..", "public", VOICE_MODEL.path));

  it("is shipped with the registered checksum", () => {
    expect(createHash("sha256").update(file).digest("hex")).toBe(VOICE_MODEL.sha256);
    expect(VOICE_MODEL.version).toContain(VOICE_MODEL.sha256.slice(0, 8));
  });

  it("runs, does not take tones and noise for speech, and wipes the sound", async () => {
    const engine = await VoiceEngine.create(new Uint8Array(file));
    let seed = 7;
    const noise = () => ((seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647 - 0.5) * 0.6;
    const sounds = [
      Float32Array.from({ length: VOICE_SAMPLE_RATE }, noise),
      Float32Array.from({ length: VOICE_SAMPLE_RATE }, (_, index) => 0.5 * Math.sin((2 * Math.PI * 440 * index) / VOICE_SAMPLE_RATE)),
      new Float32Array(VOICE_SAMPLE_RATE),
    ];
    for (const samples of sounds) {
      const result = await engine.probabilities(samples);
      expect(result).toHaveLength(Math.floor(VOICE_SAMPLE_RATE / VOICE_FRAME));
      expect(result.filter((value) => value >= 0.6).length).toBeLessThan(5);
      expect(samples.every((value) => value === 0)).toBe(true);
    }
  });

  it("refuses a file with another checksum", async () => {
    await expect(VoiceEngine.create(new Uint8Array([1, 2, 3]))).rejects.toThrow("MODEL_HASH_MISMATCH");
  });
});
