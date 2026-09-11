/** Хранилища чанков ring buffer: в памяти (тесты/fallback) и AES-GCM в IndexedDB (ТЗ §16 encrypted ring buffer). */
import { decryptBytes, encryptBytes, generateSessionKey } from './crypto';
import { indexedDbAvailable, openClientAiDb, type ClientAiDb } from '../storage/db';

export interface ChunkStore {
  put(seq: number, bytes: Uint8Array): Promise<void>;
  get(seq: number): Promise<Uint8Array | null>;
  delete(seqs: number[]): Promise<void>;
  clear(): Promise<void>;
}

export class MemoryChunkStore implements ChunkStore {
  private readonly map = new Map<number, Uint8Array>();
  async put(seq: number, bytes: Uint8Array): Promise<void> {
    this.map.set(seq, bytes);
  }
  async get(seq: number): Promise<Uint8Array | null> {
    return this.map.get(seq) ?? null;
  }
  async delete(seqs: number[]): Promise<void> {
    for (const s of seqs) this.map.delete(s);
  }
  async clear(): Promise<void> {
    this.map.clear();
  }
  get size(): number {
    return this.map.size;
  }
}

export interface EncryptedChunkStoreOptions {
  /** Область (sessionId + kind), чтобы чанки разных потоков не пересекались. */
  scope: string;
  key?: CryptoKey;
  dbName?: string;
}

/** Чанки шифруются non-extractable ключом сессии; после закрытия вкладки они нечитаемы и удаляются при следующем старте. */
export class EncryptedChunkStore implements ChunkStore {
  private db: ClientAiDb | null = null;
  private key: CryptoKey | null;
  private readonly scope: string;
  private readonly dbName: string | undefined;
  private opening: Promise<void> | null = null;

  constructor(options: EncryptedChunkStoreOptions) {
    this.scope = options.scope;
    this.key = options.key ?? null;
    this.dbName = options.dbName;
  }

  async open(): Promise<void> {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      if (!this.key) this.key = await generateSessionKey(false);
      if (indexedDbAvailable()) {
        this.db = await openClientAiDb(this.dbName);
        // Остатки предыдущей загрузки страницы: ключа уже нет — удаляем.
        const stale = await this.db.getAllKeysFromIndex('chunks', 'by_scope', this.scope);
        if (stale.length > 0) {
          const tx = this.db.transaction('chunks', 'readwrite');
          await Promise.all([...stale.map((k) => tx.store.delete(k)), tx.done]);
        }
      }
    })();
    return this.opening;
  }

  async put(seq: number, bytes: Uint8Array): Promise<void> {
    await this.open();
    const enc = await encryptBytes(this.key!, bytes);
    if (!this.db) throw new Error('IndexedDB недоступен');
    await this.db.put('chunks', { key: this.rowKey(seq), scope: this.scope, seq, iv: enc.iv, data: enc.data, size: bytes.byteLength });
  }

  async get(seq: number): Promise<Uint8Array | null> {
    await this.open();
    if (!this.db) return null;
    const row = await this.db.get('chunks', this.rowKey(seq));
    if (!row) return null;
    return decryptBytes(this.key!, { iv: row.iv, data: row.data });
  }

  async delete(seqs: number[]): Promise<void> {
    if (!this.db || seqs.length === 0) return;
    const tx = this.db.transaction('chunks', 'readwrite');
    await Promise.all([...seqs.map((s) => tx.store.delete(this.rowKey(s))), tx.done]);
  }

  async clear(): Promise<void> {
    if (!this.db) return;
    const keys = await this.db.getAllKeysFromIndex('chunks', 'by_scope', this.scope);
    const tx = this.db.transaction('chunks', 'readwrite');
    await Promise.all([...keys.map((k) => tx.store.delete(k)), tx.done]);
  }

  private rowKey(seq: number): string {
    return `${this.scope}:${seq}`;
  }
}

/** Выбор хранилища: IndexedDB + AES-GCM, иначе память (при недоступности IndexedDB/WebCrypto). */
export async function createChunkStore(scope: string, dbName?: string): Promise<ChunkStore> {
  const c = (globalThis as { crypto?: Partial<Crypto> }).crypto;
  if (indexedDbAvailable() && c && c.subtle) {
    try {
      const store = new EncryptedChunkStore({ scope, dbName });
      await store.open();
      return store;
    } catch {
      /* fallback */
    }
  }
  return new MemoryChunkStore();
}
