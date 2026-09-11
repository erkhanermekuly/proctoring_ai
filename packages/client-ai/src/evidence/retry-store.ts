/**
 * Персистентная retry-очередь evidence (ТЗ §16, §23): неотправленные клипы хранятся в IndexedDB
 * зашифрованными (AES-GCM, non-extractable CryptoKey, сохранённый в той же БД), чтобы приложение
 * могло возобновить загрузку после перезагрузки страницы. Uploader — на стороне приложения.
 */
import type { EvidenceClip } from './clip';
import { blobToBytes, decryptBytes, encryptBytes, generateSessionKey } from './crypto';
import { indexedDbAvailable, openClientAiDb, type ClientAiDb } from '../storage/db';
import { uuid } from '../util/uuid';

export type ClipMeta = Omit<EvidenceClip, 'blob'> & { sizeBytes: number };

export interface StoredClip {
  id: string;
  sessionId: string;
  createdAt: number;
  meta: ClipMeta;
  blob: Blob;
}

export interface StoredClipSummary {
  id: string;
  sessionId: string;
  createdAt: number;
  meta: ClipMeta;
}

export interface EvidenceRetryStoreOptions {
  sessionId: string;
  dbName?: string;
  keyId?: string;
}

export class EvidenceRetryStore {
  private db: ClientAiDb | null = null;
  private key: CryptoKey | null = null;
  private readonly sessionId: string;
  private readonly dbName: string | undefined;
  private readonly keyId: string;
  private opening: Promise<boolean> | null = null;

  constructor(options: EvidenceRetryStoreOptions) {
    this.sessionId = options.sessionId;
    this.dbName = options.dbName;
    this.keyId = options.keyId ?? 'evidence-retry';
  }

  /** true — хранилище доступно; false — IndexedDB/WebCrypto нет (очередь только в памяти приложения). */
  open(): Promise<boolean> {
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const c = (globalThis as { crypto?: Partial<Crypto> }).crypto;
      if (!indexedDbAvailable() || !c || !c.subtle) return false;
      try {
        this.db = await openClientAiDb(this.dbName);
        const row = await this.db.get('keys', this.keyId);
        if (row) this.key = row.key;
        else {
          this.key = await generateSessionKey(false);
          await this.db.put('keys', { id: this.keyId, key: this.key });
        }
        return true;
      } catch {
        this.db = null;
        return false;
      }
    })();
    return this.opening;
  }

  async putClip(clip: EvidenceClip, id: string = clip.clipId || uuid()): Promise<string> {
    if (!(await this.open()) || !this.db || !this.key) throw new Error('retry-store недоступен');
    const bytes = await blobToBytes(clip.blob);
    const enc = await encryptBytes(this.key, bytes);
    const meta = { ...clip, sizeBytes: bytes.byteLength } as ClipMeta & { blob?: Blob };
    delete meta.blob;
    await this.db.put('clips', { id, sessionId: this.sessionId, createdAt: Date.now(), meta, iv: enc.iv, data: enc.data });
    return id;
  }

  async listClips(): Promise<StoredClip[]> {
    if (!(await this.open()) || !this.db || !this.key) return [];
    const rows = await this.db.getAllFromIndex('clips', 'by_session', this.sessionId);
    rows.sort((a, b) => a.createdAt - b.createdAt);
    const out: StoredClip[] = [];
    for (const row of rows) {
      try {
        const bytes = await decryptBytes(this.key, { iv: row.iv, data: row.data });
        const meta = row.meta as unknown as ClipMeta;
        out.push({ id: row.id, sessionId: row.sessionId, createdAt: row.createdAt, meta, blob: new Blob([bytes as BlobPart], { type: meta.mimeType }) });
      } catch {
        // ключ утерян (очищены данные сайта) — запись нечитаема, удаляем
        await this.db.delete('clips', row.id).catch(() => undefined);
      }
    }
    return out;
  }

  async listSummaries(): Promise<StoredClipSummary[]> {
    if (!(await this.open()) || !this.db) return [];
    const rows = await this.db.getAllFromIndex('clips', 'by_session', this.sessionId);
    return rows.map((r) => ({ id: r.id, sessionId: r.sessionId, createdAt: r.createdAt, meta: r.meta as unknown as ClipMeta }));
  }

  async removeClip(id: string): Promise<void> {
    if (!(await this.open()) || !this.db) return;
    await this.db.delete('clips', id);
  }

  async clear(): Promise<void> {
    if (!(await this.open()) || !this.db) return;
    const keys = await this.db.getAllKeysFromIndex('clips', 'by_session', this.sessionId);
    const tx = this.db.transaction('clips', 'readwrite');
    await Promise.all([...keys.map((k) => tx.store.delete(k)), tx.done]);
  }
}
