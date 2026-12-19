import { beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";

import { EvidenceUploadQueue, type EvidenceUploadJob } from "./evidenceUpload";

Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rawRecords(): Promise<Record<string, unknown>[]> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("proctoring-evidence");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const transaction = database.transaction("upload-queue", "readonly");
  const records = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const request = transaction.objectStore("upload-queue").getAll();
    request.onsuccess = () => resolve(request.result as Record<string, unknown>[]);
    request.onerror = () => reject(request.error);
  });
  database.close();
  return records;
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

describe("evidence upload queue", () => {
  it("leaves jobs the processing policy does not accept exactly as they are (plan P0-03)", async () => {
    const queue = new EvidenceUploadQueue();
    await queue.enqueue({ id: "old", sessionId: "old-attempt", payload: new Blob(["old-media"], { type: "video/webm" }) });
    await queue.enqueue({ id: "new", sessionId: "current", payload: new Blob(["clip"], { type: "video/webm" }) });
    const before = (await queue.list()).find((job) => job.id === "old");
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const upload = vi.fn(async () => undefined);

    expect(await queue.flush(upload, 10_000, (job) => job.sessionId === "current")).toBe(1);

    // The refused job is neither decrypted nor sent, and its record is not changed.
    expect(upload).toHaveBeenCalledOnce();
    expect(decrypt).toHaveBeenCalledOnce();
    expect(await queue.list()).toEqual([before]);
    expect(before).toMatchObject({ attempts: 0, nextAttemptAt: 0 });

    // Nothing is accepted (a local-only origin): the queue stays on the device untouched.
    expect(await queue.flush(upload, 20_000, () => false)).toBe(0);
    expect(upload).toHaveBeenCalledOnce();
    expect(await queue.list()).toEqual([before]);
    decrypt.mockRestore();
  });

  it("persists backoff after an async failure and removes the job after an async success", async () => {
    const queue = new EvidenceUploadQueue();
    await queue.enqueue({ id: "e1", sessionId: "s1", payload: new Blob(["evidence-bytes"], { type: "video/webm" }) });

    const failing = vi.fn(async () => {
      await delay(25);
      throw new Error("offline");
    });
    expect(await queue.flush(failing, 10_000)).toBe(0);
    expect(failing).toHaveBeenCalledOnce();
    let [job] = await queue.list();
    expect(job).toMatchObject({ id: "e1", attempts: 1, nextAttemptAt: 11_000, sizeBytes: 14, contentType: "video/webm" });
    expect(job).not.toHaveProperty("payload");

    // До nextAttemptAt задание не трогается.
    expect(await queue.flush(failing, 10_500)).toBe(0);
    expect(failing).toHaveBeenCalledOnce();

    expect(await queue.flush(failing, 11_000)).toBe(0);
    [job] = await queue.list();
    expect(job).toMatchObject({ attempts: 2, nextAttemptAt: 13_000 });

    const uploaded: EvidenceUploadJob[] = [];
    const succeeding = vi.fn(async (item: EvidenceUploadJob) => {
      await delay(25);
      uploaded.push(item);
    });
    expect(await queue.flush(succeeding, 13_000)).toBe(1);
    expect(await queue.list()).toHaveLength(0);
    expect(uploaded).toHaveLength(1);
    expect(await uploaded[0].payload.text()).toBe("evidence-bytes");
    expect(uploaded[0].payload.type).toBe("video/webm");
  });

  it("stores only ciphertext and IV on disk, never the plaintext", async () => {
    const queue = new EvidenceUploadQueue();
    const plaintext = "top-secret-frame-data";
    await queue.enqueue({
      id: "e2",
      sessionId: "s1",
      payload: new Blob([plaintext]),
      triggerIds: ["evt-1"],
      metadata: { reason: "FACE_MISSING" },
    });
    const [record] = await rawRecords();
    expect(record).not.toHaveProperty("payload");
    expect(record.iv).toBeInstanceOf(Uint8Array);
    expect((record.iv as Uint8Array).byteLength).toBe(12);
    const stored = Buffer.from(record.ciphertext as ArrayBuffer).toString("latin1");
    expect(stored).not.toContain(plaintext);
    expect(record).toMatchObject({ triggerIds: ["evt-1"], metadata: { reason: "FACE_MISSING" }, contentType: "video/webm" });

    // Ключ лежит в IndexedDB и не извлекаем.
    const database = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open("proctoring-evidence");
      request.onsuccess = () => resolve(request.result);
    });
    const key = await new Promise<{ key: CryptoKey }>((resolve) => {
      const request = database.transaction("keys").objectStore("keys").get("evidence-upload");
      request.onsuccess = () => resolve(request.result as { key: CryptoKey });
    });
    database.close();
    expect(key.key.extractable).toBe(false);

    // Другой экземпляр очереди (другая вкладка) расшифровывает тем же сохранённым ключом.
    const other = new EvidenceUploadQueue();
    const seen: string[] = [];
    expect(await other.flush(async (job) => { seen.push(await job.payload.text()); }, Date.now())).toBe(1);
    expect(seen).toEqual([plaintext]);
  });

  it("ignores duplicate enqueue for the same id", async () => {
    const queue = new EvidenceUploadQueue();
    await queue.enqueue({ id: "e3", sessionId: "s1", payload: new Blob(["a"]) });
    await queue.enqueue({ id: "e3", sessionId: "s1", payload: new Blob(["b"]) });
    expect(await queue.list()).toHaveLength(1);
  });
});
