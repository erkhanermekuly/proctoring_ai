import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SEGMENT_MS, SessionRecorder, type RecordedSegment } from "./sessionRecording";

class FakeRecorder extends EventTarget {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = () => true;
  state: "inactive" | "recording" = "inactive";
  mimeType = "video/webm;codecs=vp8,opus";
  constructor(public stream: MediaStream, public options: MediaRecorderOptions) {
    super();
    FakeRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    const data = Object.assign(new Event("dataavailable"), { data: new Blob(["chunk"], { type: "video/webm" }) });
    this.dispatchEvent(data);
    this.dispatchEvent(new Event("stop"));
  }
}

const stream = {
  getVideoTracks: () => [{ readyState: "live" }],
  getAudioTracks: () => [{ readyState: "live" }],
} as unknown as MediaStream;

describe("SessionRecorder", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeRecorder.instances = [];
    vi.stubGlobal("MediaRecorder", FakeRecorder);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("records independent segments in order and saves the last one on stop", async () => {
    const saved: RecordedSegment[] = [];
    const recorder = new SessionRecorder(150_000, async (segment) => {
      saved.push(segment);
    });
    recorder.attach(() => stream);
    expect(FakeRecorder.instances).toHaveLength(1);
    expect(FakeRecorder.instances[0].options).toMatchObject({ videoBitsPerSecond: 150_000, mimeType: "video/webm;codecs=vp8,opus" });
    await vi.advanceTimersByTimeAsync(SEGMENT_MS);
    expect(saved.map((segment) => segment.index)).toEqual([0]);
    expect(FakeRecorder.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    await recorder.stop();
    expect(saved.map((segment) => segment.index)).toEqual([0, 1]);
    expect(saved[0].codec).toBe("VP8");
    expect(saved[1].durationMs).toBe(20_000);
    await vi.advanceTimersByTimeAsync(SEGMENT_MS * 2);
    expect(FakeRecorder.instances).toHaveLength(2);
  });

  it("does not start without a live camera track", () => {
    const recorder = new SessionRecorder(150_000, async () => undefined);
    recorder.attach(() => null);
    expect(recorder.recording).toBe(false);
  });
});
