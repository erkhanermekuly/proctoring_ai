/**
 * Локальное хранилище ответов (IndexedDB, ТЗ §11, §23): ответ сначала сохраняется локально,
 * затем отправляется на сервер; удаляется из очереди только после подтверждения.
 */
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export interface PendingAnswer {
  key: string; // `${sessionId}:${questionId}`
  session_id: string;
  question_id: string;
  answer: Record<string, unknown> | null;
  idempotency_key: string;
  client_timestamp: string;
  attempts: number;
}

export interface LocalAnswer {
  key: string;
  session_id: string;
  question_id: string;
  answer: Record<string, unknown> | null;
  version: number;
  updated_at: string;
}

interface ExamDB extends DBSchema {
  pending: { key: string; value: PendingAnswer; indexes: { by_session: string } };
  answers: { key: string; value: LocalAnswer; indexes: { by_session: string } };
}

let dbPromise: Promise<IDBPDatabase<ExamDB>> | null = null;

function db(): Promise<IDBPDatabase<ExamDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ExamDB>('proctoring-exam', 1, {
      upgrade(d) {
        const p = d.createObjectStore('pending', { keyPath: 'key' });
        p.createIndex('by_session', 'session_id');
        const a = d.createObjectStore('answers', { keyPath: 'key' });
        a.createIndex('by_session', 'session_id');
      },
    });
  }
  return dbPromise;
}

export function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().replace(/-/g, '') : `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

export const answersStore = {
  async put(sessionId: string, questionId: string, answer: Record<string, unknown> | null): Promise<PendingAnswer> {
    const d = await db();
    const key = `${sessionId}:${questionId}`;
    const pending: PendingAnswer = { key, session_id: sessionId, question_id: questionId, answer, idempotency_key: newIdempotencyKey(), client_timestamp: new Date().toISOString(), attempts: 0 };
    const tx = d.transaction(['pending', 'answers'], 'readwrite');
    await tx.objectStore('pending').put(pending);
    const existing = await tx.objectStore('answers').get(key);
    await tx.objectStore('answers').put({ key, session_id: sessionId, question_id: questionId, answer, version: existing?.version ?? 0, updated_at: pending.client_timestamp });
    await tx.done;
    return pending;
  },
  async pending(sessionId: string): Promise<PendingAnswer[]> {
    return (await db()).getAllFromIndex('pending', 'by_session', sessionId);
  },
  async ack(sessionId: string, questionId: string, idempotencyKey: string, version: number): Promise<void> {
    const d = await db();
    const key = `${sessionId}:${questionId}`;
    const tx = d.transaction(['pending', 'answers'], 'readwrite');
    const p = await tx.objectStore('pending').get(key);
    // удаляем только если не появилась более новая ревизия
    if (p && p.idempotency_key === idempotencyKey) await tx.objectStore('pending').delete(key);
    const a = await tx.objectStore('answers').get(key);
    if (a) await tx.objectStore('answers').put({ ...a, version: Math.max(a.version, version) });
    await tx.done;
  },
  async bumpAttempts(sessionId: string, questionIds: string[]): Promise<void> {
    const d = await db();
    const tx = d.transaction('pending', 'readwrite');
    for (const q of questionIds) {
      const p = await tx.store.get(`${sessionId}:${q}`);
      if (p) await tx.store.put({ ...p, attempts: p.attempts + 1 });
    }
    await tx.done;
  },
  async local(sessionId: string): Promise<LocalAnswer[]> {
    return (await db()).getAllFromIndex('answers', 'by_session', sessionId);
  },
  async seed(sessionId: string, answers: { question_id: string; answer: Record<string, unknown> | null; version: number; updated_at: string }[]): Promise<void> {
    const d = await db();
    const tx = d.transaction('answers', 'readwrite');
    for (const a of answers) {
      const key = `${sessionId}:${a.question_id}`;
      const existing = await tx.store.get(key);
      if (!existing || existing.version < a.version) await tx.store.put({ key, session_id: sessionId, question_id: a.question_id, answer: a.answer, version: a.version, updated_at: a.updated_at });
    }
    await tx.done;
  },
  async clear(sessionId: string): Promise<void> {
    const d = await db();
    const tx = d.transaction(['pending', 'answers'], 'readwrite');
    for (const store of ['pending', 'answers'] as const) {
      const keys = await tx.objectStore(store).index('by_session').getAllKeys(sessionId);
      for (const k of keys) await tx.objectStore(store).delete(k);
    }
    await tx.done;
  },
};
