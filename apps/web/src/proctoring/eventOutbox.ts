import { uuid } from "../lib/uuid";
import { isServerClockSynced, syncServerClock, toServerIso } from "./clock";
import type { ClientEvent } from "./events";
import { PROCTORING_REQUEST_TIMEOUT_MS, requestSignal } from "./net";
import {
  EVENTS,
  STATE,
  confirmedEventIds,
  done,
  pendingEvents,
  putEvents,
  quarantineEvents,
  recordConfirmed,
  result,
  sortBySequence,
  withDatabase,
  bySession,
  type OutboxState,
  type QueuedEvent,
} from "./outboxStore";

/**
 * Outbox событий прокторинга (IndexedDB): монотонная нумерация `sequence_number` в рамках
 * сессии, отправка батчами ≤ 200 в `POST /sessions/{id}/events`, подтверждение по
 * `last_confirmed_sequence` и восстановление после реконнекта через `GET /sessions/{id}/sync-state`.
 *
 * Метки времени ставятся по серверным часам (clock.ts), а не по часам ПК. Ответ 422
 * `EVENT_TIMESTAMP_OUT_OF_RANGE` перепривязывает часы к `server_time`, события из
 * `sequence_numbers` перештамповываются один раз, а при повторном отказе уходят в карантин —
 * очередь не блокируется. Подтверждённые события запоминаются как «клиентский id → серверный
 * id»: evidence ссылается на событие только после подтверждения (B8).
 * Аутентификацию добавляет переданный `fetcher` (`apiFetch` из api.ts).
 */
export type { QueuedEvent } from "./outboxStore";
export { clearSessionEvents, confirmedEventIds, pendingEvents, quarantinedEvents } from "./outboxStore";

export interface EventBatchResponse {
  accepted: number;
  last_confirmed_sequence: number;
  event_ids?: Record<string, string>;
  server_time?: string;
}

export interface SyncStateResponse {
  status?: string;
  server_time?: string;
  server_deadline?: string | null;
  last_confirmed_event_sequence: number;
  answer_versions?: Record<string, number>;
}

export interface ReconcileResult {
  lastSequence: number;
  serverDeadline: string | null;
  serverTime: string | null;
  status: string | null;
  answerVersions: Record<string, number>;
}

export interface ReconcileOptions {
  /** Максимум итераций отправки очереди (по умолчанию 20). */
  maxIterations?: number;
  /** Базовая пауза между итерациями, растёт экспоненциально до 2 с (по умолчанию 100 мс). */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface ErrorDetail {
  code?: string;
  last_confirmed_sequence?: number;
  server_time?: string;
  sequence_numbers?: number[];
}

const BATCH_LIMIT = 200;
const MAX_ATTEMPTS = 6;
const SEQUENCE_CONFLICT = "EVENT_SEQUENCE_CONFLICT";
const TIMESTAMP_OUT_OF_RANGE = "EVENT_TIMESTAMP_OUT_OF_RANGE";

/** Защита от параллельного sync одной сессии (online-событие + reconcile + таймер). */
const inFlight = new Map<string, Promise<number>>();
/** 429 RATE_LIMITED: до этого момента (epoch ms) очередь сессии не отправляется. */
const retryAt = new Map<string, number>();

/** Сервер ограничил частоту приёма событий; очередь сохранена и отправится позже. */
export class OutboxRateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Event sync is rate limited");
    this.name = "OutboxRateLimitedError";
  }
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("Retry-After"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1_000 : 10_000;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function localMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/** Метки по серверным часам; фиксируются один раз, чтобы повтор пачки был идентичным. */
function stamp(event: QueuedEvent): QueuedEvent {
  if (event.local_started_ms === undefined) return { ...event, stamped: true };
  return {
    ...event,
    started_at: toServerIso(event.local_started_ms),
    ended_at: event.local_ended_ms === null || event.local_ended_ms === undefined ? event.ended_at ?? null : toServerIso(event.local_ended_ms),
    stamped: true,
  };
}

function toWireEvent(event: QueuedEvent): Record<string, unknown> {
  const {
    sessionId: _sessionId,
    client_id: _clientId,
    local_started_ms: _started,
    local_ended_ms: _ended,
    stamped: _stamped,
    ...wire
  } = event;
  return wire;
}

export async function enqueueEvent(sessionId: string, event: ClientEvent): Promise<QueuedEvent> {
  const started = localMs(event.started_at);
  const base: QueuedEvent = {
    ...event,
    sessionId,
    sequence_number: 0,
    client_id: uuid(),
    local_started_ms: started ?? undefined,
    local_ended_ms: localMs(event.ended_at ?? null),
    stamped: false,
  };
  const prepared = isServerClockSynced() ? stamp(base) : base;
  return withDatabase(async (db) => {
    const tx = db.transaction([EVENTS, STATE], "readwrite");
    const stateStore = tx.objectStore(STATE);
    const state = (await result(stateStore.get(sessionId))) as OutboxState | undefined;
    const sequence = state?.next ?? 1;
    const queued: QueuedEvent = { ...prepared, sequence_number: sequence };
    tx.objectStore(EVENTS).put(queued);
    stateStore.put({ sessionId, next: sequence + 1 } satisfies OutboxState);
    await done(tx);
    return queued;
  });
}

/** Удаляет из очереди события с `sequence_number <= lastSequence`. */
export async function acknowledgeEvents(sessionId: string, lastSequence: number): Promise<void> {
  return withDatabase(async (db) => {
    const tx = db.transaction(EVENTS, "readwrite");
    const store = tx.objectStore(EVENTS);
    const keys = await result(store.getAllKeys(IDBKeyRange.bound([sessionId, 0], [sessionId, lastSequence])));
    keys.forEach((key) => store.delete(key));
    await done(tx);
  });
}

/**
 * Выравнивает локальный счётчик по серверу: `next = max(local_next, lastConfirmed + 1)`.
 * Возвращает новое значение `next`.
 */
export async function alignSequence(sessionId: string, lastConfirmed: number): Promise<number> {
  return withDatabase(async (db) => {
    const tx = db.transaction(STATE, "readwrite");
    const store = tx.objectStore(STATE);
    const state = (await result(store.get(sessionId))) as OutboxState | undefined;
    const next = Math.max(state?.next ?? 1, lastConfirmed + 1);
    store.put({ sessionId, next } satisfies OutboxState);
    await done(tx);
    return next;
  });
}

/**
 * Перенумеровывает все ожидающие события сессии начиная с `startSequence`
 * (ответ сервера `EVENT_SEQUENCE_CONFLICT`), обновляет `next`.
 */
export async function renumberPendingEvents(sessionId: string, startSequence: number): Promise<QueuedEvent[]> {
  return withDatabase(async (db) => {
    const tx = db.transaction([EVENTS, STATE], "readwrite");
    const store = tx.objectStore(EVENTS);
    const items = sortBySequence(await bySession<QueuedEvent>(store, sessionId));
    items.forEach((item) => store.delete([sessionId, item.sequence_number]));
    const renumbered = items.map((item, index) => ({ ...item, sequence_number: startSequence + index }));
    renumbered.forEach((item) => store.put(item));
    tx.objectStore(STATE).put({ sessionId, next: startSequence + renumbered.length } satisfies OutboxState);
    await done(tx);
    return renumbered;
  });
}

async function readErrorDetail(response: Response): Promise<ErrorDetail | null> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    return body && typeof body.detail === "object" && body.detail !== null && !Array.isArray(body.detail)
      ? (body.detail as ErrorDetail)
      : null;
  } catch {
    return null;
  }
}

async function stampUnstamped(events: QueuedEvent[]): Promise<QueuedEvent[]> {
  if (!isServerClockSynced()) return events;
  const changed = events.filter((event) => !event.stamped).map(stamp);
  if (!changed.length) return events;
  await putEvents(changed);
  const byKey = new Map(changed.map((event) => [event.sequence_number, event]));
  return events.map((event) => byKey.get(event.sequence_number) ?? event);
}

async function performSync(sessionId: string, apiBaseUrl: string, fetcher: typeof fetch): Promise<number> {
  const blockedFor = (retryAt.get(sessionId) ?? 0) - Date.now();
  if (blockedFor > 0) throw new OutboxRateLimitedError(blockedFor);
  let queued = await pendingEvents(sessionId);
  if (!queued.length) return 0;
  const restamped = new Set<number>();
  let conflictRetried = false;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && queued.length; attempt += 1) {
    queued = await stampUnstamped(queued);
    const batch = queued.slice(0, BATCH_LIMIT);
    const sentAt = Date.now();
    const response = await fetcher(`${apiBaseUrl}/sessions/${sessionId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch.map(toWireEvent) }),
      signal: requestSignal(PROCTORING_REQUEST_TIMEOUT_MS),
    });
    if (response.ok) {
      const body = (await response.json()) as EventBatchResponse;
      syncServerClock(body.server_time, Date.now(), Date.now() - sentAt);
      const ids = body.event_ids ?? {};
      await recordConfirmed(
        batch
          .filter((event) => event.client_id && ids[String(event.sequence_number)])
          .map((event) => ({ sessionId, clientId: event.client_id as string, eventId: ids[String(event.sequence_number)] })),
      );
      await acknowledgeEvents(sessionId, body.last_confirmed_sequence);
      await alignSequence(sessionId, body.last_confirmed_sequence);
      return body.last_confirmed_sequence;
    }
    if (response.status === 429) {
      // Ограничение частоты: события остаются в очереди, повтор — после Retry-After.
      const wait = retryAfterMs(response);
      retryAt.set(sessionId, Date.now() + wait);
      throw new OutboxRateLimitedError(wait);
    }
    const detail = await readErrorDetail(response);
    if (response.status === 409 && detail?.code === SEQUENCE_CONFLICT && !conflictRetried) {
      conflictRetried = true;
      if (typeof detail.last_confirmed_sequence === "number") {
        queued = await renumberPendingEvents(sessionId, detail.last_confirmed_sequence + 1);
        continue;
      }
    }
    if (response.status === 422) {
      const listed = new Set(detail?.sequence_numbers ?? batch.map((event) => event.sequence_number));
      const offending = batch.filter((event) => listed.has(event.sequence_number));
      if (detail?.code === TIMESTAMP_OUT_OF_RANGE) {
        // Часы ПК сбиты: перепривязка к серверу и одна попытка перештамповать.
        syncServerClock(detail.server_time, Date.now(), Date.now() - sentAt);
        const retry = offending.filter((event) => !restamped.has(event.sequence_number) && event.local_started_ms !== undefined);
        if (retry.length) {
          retry.forEach((event) => restamped.add(event.sequence_number));
          await putEvents(retry.map(stamp));
          queued = await pendingEvents(sessionId);
          continue;
        }
      }
      await quarantineEvents(offending.length ? offending : batch, detail?.code ?? "VALIDATION_FAILED");
      queued = await pendingEvents(sessionId);
      continue;
    }
    throw new Error(`Event sync failed: ${response.status}`);
  }
  return 0;
}

/**
 * Отправляет один батч (≤ 200) ожидающих событий. Возвращает `last_confirmed_sequence`
 * сервера (0, если очередь пуста). Повторный вызов для той же сессии во время выполнения
 * возвращает уже запущенный promise.
 */
export function syncEventOutbox(
  sessionId: string,
  apiBaseUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const running = inFlight.get(sessionId);
  if (running) return running;
  const task = performSync(sessionId, apiBaseUrl, fetcher).finally(() => {
    inFlight.delete(sessionId);
  });
  inFlight.set(sessionId, task);
  return task;
}

/** Состояние сервера (sync-state): часы, выравнивание нумерации и подтверждённые события. */
export async function fetchSyncState(
  sessionId: string,
  apiBaseUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<SyncStateResponse> {
  const sentAt = Date.now();
  const response = await fetcher(`${apiBaseUrl}/sessions/${sessionId}/sync-state`, {
    headers: { Accept: "application/json" },
    signal: requestSignal(PROCTORING_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Sync state failed: ${response.status}`);
  const state = (await response.json()) as SyncStateResponse;
  syncServerClock(state.server_time, Date.now(), Date.now() - sentAt);
  const lastConfirmed = state.last_confirmed_event_sequence ?? 0;
  await acknowledgeEvents(sessionId, lastConfirmed);
  await alignSequence(sessionId, lastConfirmed);
  return state;
}

export async function reconcileAfterReconnect(
  sessionId: string,
  apiBaseUrl: string,
  fetcher: typeof fetch = fetch,
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const { maxIterations = 20, backoffMs = 100, sleep = wait } = options;
  const state = await fetchSyncState(sessionId, apiBaseUrl, fetcher);
  let lastSequence = state.last_confirmed_event_sequence ?? 0;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if ((await pendingEvents(sessionId)).length === 0) break;
    try {
      lastSequence = Math.max(lastSequence, await syncEventOutbox(sessionId, apiBaseUrl, fetcher));
    } catch {
      // 429/5xx/сеть: события остаются в очереди (их дошлёт таймер), а состояние сервера
      // (часы, дедлайн, версии ответов) всё равно возвращается вызывающему.
      break;
    }
    if ((await pendingEvents(sessionId)).length > 0) {
      await sleep(Math.min(2_000, backoffMs * 2 ** iteration));
    }
  }
  return {
    lastSequence,
    serverDeadline: state.server_deadline ?? null,
    serverTime: state.server_time ?? null,
    status: state.status ?? null,
    answerVersions: state.answer_versions ?? {},
  };
}

export function installReconnectSync(sync: () => Promise<unknown>): () => void {
  const online = () => {
    sync().catch(() => undefined);
  };
  window.addEventListener("online", online);
  return () => window.removeEventListener("online", online);
}

/** Есть ли у сессии неотправленные события. */
export async function hasPendingEvents(sessionId: string): Promise<boolean> {
  return (await pendingEvents(sessionId)).length > 0;
}

/** Серверные id по клиентским (см. outboxStore.confirmedEventIds). */
export function resolveConfirmedEvents(sessionId: string, clientIds: string[]): Promise<Map<string, string | null>> {
  return confirmedEventIds(sessionId, clientIds);
}
