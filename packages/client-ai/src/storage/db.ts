/**
 * IndexedDB пакета (idb): очередь событий (ТЗ §23), зашифрованные чанки ring buffer (§16),
 * retry-очередь evidence (§16, §23) и non-extractable ключи AES-GCM.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const DB_NAME = 'proctoring-client-ai';
export const DB_VERSION = 1;

export interface StoredEventRow {
  key: string; // `${sessionId}:${seq}`
  sessionId: string;
  seq: number;
  clientEventId: string;
  event: unknown;
}

export interface StoredChunkRow {
  key: string; // `${scope}:${seq}`
  scope: string;
  seq: number;
  iv: ArrayBuffer;
  data: ArrayBuffer;
  size: number;
}

export interface StoredClipRow {
  id: string;
  sessionId: string;
  createdAt: number;
  meta: Record<string, unknown>;
  iv: ArrayBuffer;
  data: ArrayBuffer;
}

export interface StoredKeyRow {
  id: string;
  key: CryptoKey;
}

interface ClientAiSchema extends DBSchema {
  events: { key: string; value: StoredEventRow; indexes: { by_session: string; by_client_event: string } };
  chunks: { key: string; value: StoredChunkRow; indexes: { by_scope: string } };
  clips: { key: string; value: StoredClipRow; indexes: { by_session: string } };
  keys: { key: string; value: StoredKeyRow };
}

export type ClientAiDb = IDBPDatabase<ClientAiSchema>;

let shared: Promise<ClientAiDb> | null = null;

export function indexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

export function openClientAiDb(name = DB_NAME): Promise<ClientAiDb> {
  if (name === DB_NAME && shared) return shared;
  const p = openDB<ClientAiSchema>(name, DB_VERSION, {
    upgrade(db) {
      const events = db.createObjectStore('events', { keyPath: 'key' });
      events.createIndex('by_session', 'sessionId');
      events.createIndex('by_client_event', 'clientEventId');
      const chunks = db.createObjectStore('chunks', { keyPath: 'key' });
      chunks.createIndex('by_scope', 'scope');
      const clips = db.createObjectStore('clips', { keyPath: 'id' });
      clips.createIndex('by_session', 'sessionId');
      db.createObjectStore('keys', { keyPath: 'id' });
    },
  });
  if (name === DB_NAME) shared = p;
  return p;
}

/** Сбрасывает кэш соединения (тесты). */
export function resetClientAiDb(): void {
  shared = null;
}
