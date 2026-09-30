/**
 * Хранилище outbox событий (IndexedDB `proctoring-events`, v2):
 * - `events`     — ожидающие отправки события, ключ [sessionId, sequence_number];
 * - `state`      — счётчик `next` на сессию;
 * - `confirmed`  — клиентский id события → серверный id (или null, если событие в карантине):
 *                  evidence ссылается на событие только после его подтверждения (B8);
 * - `quarantine` — события, которые сервер не принимает (метка времени вне окна после
 *                  перепривязки часов, неизвестный тип): очередь не блокируется (A-4).
 */
import type { ClientEvent } from "./events";

export interface QueuedEvent extends ClientEvent {
  sessionId: string;
  sequence_number: number;
  /** Стабильный клиентский id: не меняется при перенумерации. */
  client_id?: string;
  /** Локальные метки (epoch ms): по ним ставится серверное время. */
  local_started_ms?: number;
  local_ended_ms?: number | null;
  /** Метки started_at/ended_at уже переведены в серверное время и зафиксированы. */
  stamped?: boolean;
}

export interface OutboxState {
  sessionId: string;
  next: number;
}

export interface ConfirmedEvent {
  sessionId: string;
  clientId: string;
  eventId: string | null;
}

export interface QuarantinedEvent {
  sessionId: string;
  clientId: string;
  sequence_number: number;
  event_type: string;
  started_at: string;
  reason: string;
  at: number;
}

const DB = "proctoring-events";
const VERSION = 2;
export const EVENTS = "events";
export const STATE = "state";
export const CONFIRMED = "confirmed";
export const QUARANTINE = "quarantine";
const BY_SESSION = "by-session";

export function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function database(): Promise<IDBDatabase> {
  const request = indexedDB.open(DB, VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(EVENTS)) {
      const events = db.createObjectStore(EVENTS, { keyPath: ["sessionId", "sequence_number"] });
      events.createIndex(BY_SESSION, "sessionId");
    }
    if (!db.objectStoreNames.contains(STATE)) db.createObjectStore(STATE, { keyPath: "sessionId" });
    if (!db.objectStoreNames.contains(CONFIRMED)) {
      db.createObjectStore(CONFIRMED, { keyPath: ["sessionId", "clientId"] }).createIndex(BY_SESSION, "sessionId");
    }
    if (!db.objectStoreNames.contains(QUARANTINE)) {
      db.createObjectStore(QUARANTINE, { keyPath: ["sessionId", "clientId"] }).createIndex(BY_SESSION, "sessionId");
    }
  };
  return result(request);
}

export async function withDatabase<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await database();
  try {
    return await work(db);
  } finally {
    db.close();
  }
}

export function bySession<T>(store: IDBObjectStore, sessionId: string): Promise<T[]> {
  return result(store.index(BY_SESSION).getAll(sessionId)) as Promise<T[]>;
}

export function sortBySequence(items: QueuedEvent[]): QueuedEvent[] {
  return items.sort((a, b) => a.sequence_number - b.sequence_number);
}

export async function pendingEvents(sessionId: string): Promise<QueuedEvent[]> {
  return withDatabase(async (db) => {
    const tx = db.transaction(EVENTS, "readonly");
    const items = await bySession<QueuedEvent>(tx.objectStore(EVENTS), sessionId);
    await done(tx);
    return sortBySequence(items);
  });
}

/** Перезаписывает события (новые метки времени) в одной транзакции. */
export async function putEvents(events: QueuedEvent[]): Promise<void> {
  if (!events.length) return;
  await withDatabase(async (db) => {
    const tx = db.transaction(EVENTS, "readwrite");
    const store = tx.objectStore(EVENTS);
    events.forEach((event) => store.put(event));
    await done(tx);
  });
}

export async function recordConfirmed(items: ConfirmedEvent[]): Promise<void> {
  if (!items.length) return;
  await withDatabase(async (db) => {
    const tx = db.transaction(CONFIRMED, "readwrite");
    const store = tx.objectStore(CONFIRMED);
    items.forEach((item) => store.put(item));
    await done(tx);
  });
}

/** Переносит события в карантин: удаляет из очереди, помечает их клиентские id как «нет события». */
export async function quarantineEvents(events: QueuedEvent[], reason: string): Promise<void> {
  if (!events.length) return;
  await withDatabase(async (db) => {
    const tx = db.transaction([EVENTS, QUARANTINE, CONFIRMED], "readwrite");
    const at = Date.now();
    for (const event of events) {
      tx.objectStore(EVENTS).delete([event.sessionId, event.sequence_number]);
      const clientId = event.client_id ?? `seq-${event.sequence_number}-${at}`;
      tx.objectStore(QUARANTINE).put({
        sessionId: event.sessionId,
        clientId,
        sequence_number: event.sequence_number,
        event_type: event.event_type,
        started_at: event.started_at,
        reason,
        at,
      } satisfies QuarantinedEvent);
      if (event.client_id) {
        tx.objectStore(CONFIRMED).put({ sessionId: event.sessionId, clientId, eventId: null } satisfies ConfirmedEvent);
      }
    }
    await done(tx);
  });
}

export async function quarantinedEvents(sessionId: string): Promise<QuarantinedEvent[]> {
  return withDatabase(async (db) => {
    const tx = db.transaction(QUARANTINE, "readonly");
    const items = await bySession<QuarantinedEvent>(tx.objectStore(QUARANTINE), sessionId);
    await done(tx);
    return items;
  });
}

/**
 * Серверные id подтверждённых событий по клиентским id: строка — подтверждено, null — событие
 * в карантине (ссылаться не на что), отсутствие ключа — ещё не подтверждено.
 */
export async function confirmedEventIds(sessionId: string, clientIds: string[]): Promise<Map<string, string | null>> {
  return withDatabase(async (db) => {
    const tx = db.transaction(CONFIRMED, "readonly");
    const store = tx.objectStore(CONFIRMED);
    const found = new Map<string, string | null>();
    for (const clientId of clientIds) {
      const item = (await result(store.get([sessionId, clientId]))) as ConfirmedEvent | undefined;
      if (item) found.set(clientId, item.eventId);
    }
    await done(tx);
    return found;
  });
}

/** Удаляет все локальные данные прокторинга сессии (после завершения; общие ПК). */
export async function clearSessionEvents(sessionId: string): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction([EVENTS, STATE, CONFIRMED, QUARANTINE], "readwrite");
    for (const name of [EVENTS, CONFIRMED, QUARANTINE]) {
      const store = tx.objectStore(name);
      const keys = await result(store.index(BY_SESSION).getAllKeys(sessionId));
      keys.forEach((key) => store.delete(key));
    }
    tx.objectStore(STATE).delete(sessionId);
    await done(tx);
  });
}
