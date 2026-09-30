import { beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";

import { EvidenceUploadQueue } from "./evidenceUpload";

Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

describe("evidence upload queue concurrency", () => {
  it("shares one flush between concurrent callers so a clip is uploaded once", async () => {
    const queue = new EvidenceUploadQueue();
    const other = new EvidenceUploadQueue();
    await queue.enqueue({ id: "clip-1", sessionId: "s1", payload: new Blob(["bytes"], { type: "video/webm" }) });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upload = vi.fn(async () => {
      await gate;
    });
    const first = queue.flush(upload);
    const second = other.flush(upload);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    expect(await first).toBe(1);
    expect(await second).toBe(1);
    expect(upload).toHaveBeenCalledOnce();
    expect(await queue.count("s1")).toBe(0);
  });

  it("removes jobs of one session only", async () => {
    const queue = new EvidenceUploadQueue();
    await queue.enqueue({ id: "a", sessionId: "s1", payload: new Blob(["a"]) });
    await queue.enqueue({ id: "b", sessionId: "s2", payload: new Blob(["b"]) });
    await queue.removeSession("s1");
    expect((await queue.list()).map((job) => job.id)).toEqual(["b"]);
  });
});
