import { afterEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

import {
  EncryptedEvidenceRingBuffer,
  codecFromMimeType,
  containerFromMimeType,
  mergeEvidenceWindows,
  selectRecorderMimeType,
} from "./evidenceBuffer";

Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Sprint 7 evidence", () => {
  it("merges neighboring evidence episodes", () => {
    expect(
      mergeEvidenceWindows([
        { startedAt: 1_000, endedAt: 5_000, triggerIds: ["one"] },
        { startedAt: 6_000, endedAt: 9_000, triggerIds: ["two"] },
      ]),
    ).toEqual([{ startedAt: 1_000, endedAt: 9_000, triggerIds: ["one", "two"] }]);
  });

  it("keeps buffered bytes encrypted and extracts the selected context", async () => {
    const buffer = await EncryptedEvidenceRingBuffer.create(20_000);
    await buffer.append(bytes("media-chunk"), 1_000, 2_000);
    const evidence = await buffer.extract(1_500);
    expect(await evidence.text()).toBe("media-chunk");
    expect(evidence.type).toBe("video/webm");
    expect(buffer.size).toBe(1);
  });

  it("prepends the retained init segment after the ring evicted it", async () => {
    const buffer = await EncryptedEvidenceRingBuffer.create(1_000, "video/webm;codecs=vp9");
    await buffer.append(bytes("[INIT]"), 0, 500);
    await buffer.append(bytes("[A]"), 1_000, 1_500);
    await buffer.append(bytes("[B]"), 2_000, 2_500);
    expect(buffer.size).toBe(2);
    expect(buffer.hasInitSegment).toBe(true);

    const evidence = await buffer.extract(2_200, 100, 100);
    expect(await evidence.text()).toBe("[INIT][B]");
    expect(evidence.type).toBe("video/webm");

    // Если init-чанк сам попал в окно, он не дублируется.
    const fresh = await EncryptedEvidenceRingBuffer.create(20_000);
    await fresh.append(bytes("[INIT]"), 0, 500);
    await fresh.append(bytes("[A]"), 1_000, 1_500);
    expect(await (await fresh.extract(700, 700, 700)).text()).toBe("[INIT][A]");

    fresh.clear();
    expect(fresh.size).toBe(0);
    expect(fresh.hasInitSegment).toBe(true);
    fresh.reset();
    expect(fresh.hasInitSegment).toBe(false);
  });

  it("selects the best supported recorder mime type", () => {
    vi.stubGlobal("MediaRecorder", undefined);
    expect(selectRecorderMimeType()).toBeNull();

    vi.stubGlobal("MediaRecorder", { isTypeSupported: (mime: string) => mime.includes("vp9") || mime === "video/webm" });
    expect(selectRecorderMimeType()).toBe("video/webm;codecs=vp9");

    vi.stubGlobal("MediaRecorder", { isTypeSupported: (mime: string) => mime.startsWith("video/mp4") });
    expect(selectRecorderMimeType()).toBe("video/mp4;codecs=avc1");

    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => false });
    expect(selectRecorderMimeType()).toBeNull();
  });

  it("derives codec and container from mime types", () => {
    expect(codecFromMimeType("video/mp4;codecs=avc1.42E01E")).toBe("H264");
    expect(codecFromMimeType('video/webm;codecs="h264,opus"')).toBe("H264");
    expect(codecFromMimeType("video/webm;codecs=vp9")).toBe("VP9");
    expect(codecFromMimeType("video/webm;codecs=vp8,opus")).toBe("VP8");
    expect(codecFromMimeType("video/webm")).toBe("unknown");
    expect(containerFromMimeType("video/mp4;codecs=avc1")).toBe("video/mp4");
    expect(containerFromMimeType("")).toBe("video/webm");
  });
});
