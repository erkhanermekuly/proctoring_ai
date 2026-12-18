import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EncryptedEvidenceRingBuffer, EvidenceWindow } from "./evidenceBuffer";
import { EvidenceCapture } from "./evidenceCapture";

beforeEach(() => vi.useFakeTimers({ now: 100_000 }));
afterEach(() => vi.useRealTimers());

function fakeBuffer() {
  const extract = vi.fn(async (triggerAt: number, pre: number, post: number) => new Blob([`${triggerAt - pre}-${triggerAt + post}`]));
  return { buffer: { extract, codec: "VP9" } as unknown as EncryptedEvidenceRingBuffer, extract };
}

describe("event-based evidence capture", () => {
  it("merges overlapping triggers into one clip with both trigger ids", async () => {
    const { buffer, extract } = fakeBuffer();
    const stored: Array<{ window: EvidenceWindow; types: string[] }> = [];
    const capture = new EvidenceCapture({
      preMs: 7_000,
      postMs: 7_000,
      maxClipMs: 28_000,
      getBuffer: () => buffer,
      store: async (window, _blob, _codec, types) => {
        stored.push({ window, types });
      },
    });
    capture.trigger("c:a", "PHONE_DETECTED");
    vi.advanceTimersByTime(3_000);
    capture.trigger("c:b", "MULTIPLE_FACES");
    expect(capture.size).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(extract).toHaveBeenCalledOnce();
    expect(stored).toHaveLength(1);
    expect(stored[0].window.triggerIds).toEqual(["c:a", "c:b"]);
    expect(stored[0].types).toEqual(["PHONE_DETECTED", "MULTIPLE_FACES"]);
    expect(stored[0].window.endedAt - stored[0].window.startedAt).toBe(17_000);
  });

  it("extends a pending clip while the episode continues, never beyond the buffer length", async () => {
    const { buffer } = fakeBuffer();
    const stored: EvidenceWindow[] = [];
    const capture = new EvidenceCapture({
      preMs: 10_000,
      postMs: 7_000,
      maxClipMs: 55_000,
      getBuffer: () => buffer,
      store: async (window) => {
        stored.push(window);
      },
    });
    capture.trigger("c:a", "MULTIPLE_FACES"); // 90 000 … 107 000
    vi.advanceTimersByTime(5_000);
    capture.extend("MULTIPLE_FACES", Date.now() + 7_000); // эпизод длится: до 112 000
    capture.extend("PHONE_DETECTED", Date.now() + 7_000); // такого окна нет — игнорируется
    await vi.advanceTimersByTimeAsync(8_000);
    expect(stored).toHaveLength(1);
    expect(stored[0].startedAt).toBe(90_000);
    expect(stored[0].endedAt).toBe(112_000);

    capture.trigger("c:b", "PHONE_DETECTED");
    capture.extend("PHONE_DETECTED", Date.now() + 600_000); // долгий эпизод — не длиннее кольца
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stored).toHaveLength(2);
    expect(stored[1].endedAt - stored[1].startedAt).toBe(55_000);
  });

  it("finalises pending clips immediately on flush and keeps clips within the buffer length", async () => {
    const { buffer } = fakeBuffer();
    const stored: EvidenceWindow[] = [];
    const capture = new EvidenceCapture({
      preMs: 7_000,
      postMs: 7_000,
      maxClipMs: 18_000,
      getBuffer: () => buffer,
      store: async (window) => {
        stored.push(window);
      },
    });
    capture.trigger("c:a", "PHONE_DETECTED");
    vi.advanceTimersByTime(6_000);
    capture.trigger("c:b", "PHONE_DETECTED");
    expect(capture.size).toBe(2);
    await capture.finalize(true);
    expect(stored).toHaveLength(2);
    expect(stored.every((window) => window.endedAt <= Date.now())).toBe(true);
    expect(capture.size).toBe(0);
  });
});

it.each(["NO_BUFFER","EMPTY","EXTRACT","QUEUE"])("reports %s separately from risk", async (reason) => {
  const {buffer,extract}=fakeBuffer();
  if(reason==="EMPTY") extract.mockResolvedValue(new Blob());
  if(reason==="EXTRACT") extract.mockRejectedValue(new Error("offline"));
  const failure=vi.fn();
  const capture=new EvidenceCapture({preMs:1000,postMs:1000,maxClipMs:5000,
    getBuffer:()=>reason==="NO_BUFFER"?null:buffer,
    store:async()=>{throw new Error("quota")},onFailure:failure});
  capture.trigger("c:demo","PHONE_DETECTED");
  await capture.finalize(true);
  expect(failure).toHaveBeenCalledWith(expect.objectContaining({triggerIds:["c:demo"]}),reason);
});
