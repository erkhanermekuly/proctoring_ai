import { describe, expect, it } from 'vitest';
import { encryptBytes, decryptBytes, generateSessionKey } from '../src/evidence/crypto';
import { EncryptedChunkStore, createChunkStore } from '../src/evidence/store';
import { EvidenceRetryStore } from '../src/evidence/retry-store';
import type { EvidenceClip } from '../src/evidence/clip';

describe('AES-GCM', () => {
  it('encrypt/decrypt roundtrip, non-extractable ключ', async () => {
    const key = await generateSessionKey();
    expect(key.extractable).toBe(false);
    const plain = new Uint8Array([1, 2, 3, 4, 5]);
    const enc = await encryptBytes(key, plain);
    expect(new Uint8Array(enc.data)).not.toEqual(plain);
    expect(await decryptBytes(key, enc)).toEqual(plain);
    const other = await generateSessionKey();
    await expect(decryptBytes(other, enc)).rejects.toBeDefined();
  });
});

describe('EncryptedChunkStore', () => {
  it('put/get/delete в IndexedDB с шифрованием', async () => {
    const store = new EncryptedChunkStore({ scope: 'sess:evidence_video', dbName: 'test-chunks' });
    await store.put(1, new Uint8Array([9, 9, 9]));
    await store.put(2, new Uint8Array([7]));
    expect(await store.get(1)).toEqual(new Uint8Array([9, 9, 9]));
    await store.delete([1]);
    expect(await store.get(1)).toBeNull();
    expect(await store.get(2)).toEqual(new Uint8Array([7]));
    await store.clear();
    expect(await store.get(2)).toBeNull();
    const auto = await createChunkStore('auto-scope');
    expect(auto).toBeInstanceOf(EncryptedChunkStore);
  });
});

describe('EvidenceRetryStore', () => {
  it('putClip/listClips/removeClip с шифрованием и восстановлением blob', async () => {
    const store = new EvidenceRetryStore({ sessionId: 's-retry', dbName: 'test-retry' });
    const clip: EvidenceClip = {
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'video/webm' }),
      mimeType: 'video/webm',
      codec: 'vp9',
      durationMs: 1000,
      startedAt: '2026-09-09T00:00:00.000Z',
      endedAt: '2026-09-09T00:00:01.000Z',
      triggerAt: '2026-09-09T00:00:00.500Z',
      preSeconds: 5,
      postSeconds: 5,
      sha256: 'x',
      clientEventIds: ['e'],
      kind: 'evidence_video',
      incidentId: null,
      reasons: ['manual:test'],
      clipId: 'clip-1',
    };
    const id = await store.putClip(clip);
    expect(id).toBe('clip-1');
    const list = await store.listClips();
    expect(list).toHaveLength(1);
    expect(list[0].meta.codec).toBe('vp9');
    expect(list[0].meta.sizeBytes).toBe(3);
    expect(list[0].blob.size).toBe(3);
    expect((list[0].meta as unknown as { blob?: unknown }).blob).toBeUndefined();
    // второй экземпляр (перезагрузка страницы) читает тот же ключ из БД
    const again = new EvidenceRetryStore({ sessionId: 's-retry', dbName: 'test-retry' });
    expect((await again.listSummaries()).map((s) => s.id)).toEqual(['clip-1']);
    await again.removeClip('clip-1');
    expect(await store.listClips()).toHaveLength(0);
  });
});
