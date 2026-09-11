/** WebCrypto: SHA-256 файлов evidence (ТЗ §16) и AES-GCM для чанков ring buffer в IndexedDB. */

function subtle(): SubtleCrypto {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c || !c.subtle) throw new Error('WebCrypto (crypto.subtle) недоступен — требуется secure context (HTTPS)');
  return c.subtle;
}

export async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader'));
    reader.readAsArrayBuffer(blob);
  });
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, '0');
  return out;
}

export async function sha256Hex(data: Blob | ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = data instanceof Blob ? await blobToBytes(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await subtle().digest('SHA-256', bytes as BufferSource);
  return toHex(digest);
}

/** Non-extractable ключ на сессию: не покидает браузер и не сохраняется (кроме retry-store, где хранится как CryptoKey в IndexedDB). */
export function generateSessionKey(extractable = false): Promise<CryptoKey> {
  return subtle().generateKey({ name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}

export interface EncryptedChunk {
  iv: ArrayBuffer;
  data: ArrayBuffer;
}

export async function encryptBytes(key: CryptoKey, plain: Uint8Array): Promise<EncryptedChunk> {
  const iv = new Uint8Array(12);
  (globalThis as { crypto: Crypto }).crypto.getRandomValues(iv);
  const data = await subtle().encrypt({ name: 'AES-GCM', iv }, key, plain as BufferSource);
  return { iv: iv.buffer, data };
}

export async function decryptBytes(key: CryptoKey, chunk: EncryptedChunk): Promise<Uint8Array> {
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: new Uint8Array(chunk.iv) }, key, chunk.data);
  return new Uint8Array(plain);
}
