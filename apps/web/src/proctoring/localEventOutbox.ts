/**
 * Журнал событий попытки LOCAL_ONLY (план, P0-06). На сервер уходит только закрытая схема:
 *
 *   {"client_id":"evt-17","seq":17,"event_type":"PHONE_DETECTED","offset_ms":42000,
 *    "duration_ms":1500,"model_version":"obj-1","policy_version":"local-1"}
 *
 * Ни произвольного payload, ни уверенности детектора, ни сходства лиц, ни свободного текста
 * здесь нет: событие описывается типом, смещением от старта попытки, длительностью и версиями
 * из справочника. Одно событие — один запрос; повтор того же `client_id` сервер подтверждает
 * квитанцией, а другое содержимое под тем же номером отклоняет с 409.
 *
 * IndexedDB `proctoring-local-events` хранит только неподтверждённые события и счётчик
 * нумерации: подтверждённое событие удаляется сразу, карантина и журнала отправленного нет.
 * Очередь учебных ответов — отдельная база (lib/answers.ts) и сюда не попадает.
 */
import { syncServerClock, serverClockOffsetMs } from "./clock";
import type { ClientEvent, ProctoringEventType } from "./events";
import { PROCTORING_REQUEST_TIMEOUT_MS, requestSignal } from "./net";
import { POLICY_VERSIONS, isLocalProfile } from "./sessionPolicy";

export type LocalModelVersion = "browser-1" | "face-1" | "identity-1" | "obj-1" | "audio-1";

/**
 * Справочник версий политики `local-1`: какой детектор порождает событие. Те же значения
 * проверяет сервер (app/event_catalog.py); расшифровка — docs/ai/model-cards.md.
 */
export const LOCAL_MODEL_VERSIONS: Readonly<Record<Exclude<ProctoringEventType, "IDENTITY_UNAVAILABLE">, LocalModelVersion>> = {
  TAB_HIDDEN: "browser-1",
  WINDOW_BLUR: "browser-1",
  FULLSCREEN_EXIT: "browser-1",
  SCREEN_SHARE_STOP: "browser-1",
  SCREEN_TRACK_ENDED: "browser-1",
  CAMERA_LOST: "browser-1",
  MIC_LOST: "browser-1",
  COPY_PASTE: "browser-1",
  NETWORK_LOST: "browser-1",
  FACE_MISSING: "face-1",
  MULTIPLE_FACES: "face-1",
  HEAD_AWAY: "face-1",
  IDENTITY_MISMATCH: "identity-1",
  PHONE_DETECTED: "obj-1",
  BOOK_PAPER_DETECTED: "obj-1",
  VOICE_ACTIVITY: "audio-1",
  MULTIPLE_SPEAKERS: "audio-1",
};

/** Событие только политики `hybrid-1`: на устройстве нет опорного шаблона или модели (ADR-013). */
const MODEL_VERSIONS: Readonly<Record<ProctoringEventType, LocalModelVersion>> = {
  ...LOCAL_MODEL_VERSIONS,
  IDENTITY_UNAVAILABLE: "identity-1",
};

export const MAX_OFFSET_MS = 604_800_000;
export const MAX_DURATION_MS = 86_400_000;

/** То, что уходит на сервер: ровно эти поля и никакие другие. */
export interface LocalWireEvent {
  client_id: string;
  seq: number;
  event_type: ProctoringEventType;
  offset_ms: number;
  duration_ms: number;
  model_version: LocalModelVersion;
  policy_version: string;
}

export interface PendingLocalEvent {
  sessionId: string;
  seq: number;
  event_type: ProctoringEventType;
  /** Момент события по часам устройства (epoch ms); в сеть не уходит. */
  local_started_ms: number;
  duration_ms: number;
  /** Смещение от старта попытки; фиксируется перед первой отправкой, чтобы повтор совпадал. */
  offset_ms?: number;
}

interface LocalState {
  sessionId: string;
  next: number;
}

export interface LocalSyncState {
  status?: string;
  server_time?: string;
  server_deadline?: string | null;
  started_at?: string | null;
  last_confirmed_event_sequence: number;
  answer_versions?: Record<string, number>;
  processing_profile?: string | null;
  policy_version?: string | null;
  config_hash?: string | null;
}

interface SendContext {
  policyVersion: string;
  startedAtMs: number;
}

interface ErrorDetail {
  code?: string;
  last_confirmed_sequence?: number;
  server_time?: string;
}

/** Сервер не принял схему или версию политики: попытка больше не соответствует `local-1`. */
export class LocalPolicyLostError extends Error {
  constructor(readonly code: string) {
    super(`Local event policy lost: ${code}`);
    this.name = "LocalPolicyLostError";
  }
}

export class LocalOutboxRateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Local event sync is rate limited");
    this.name = "LocalOutboxRateLimitedError";
  }
}

const DB = "proctoring-local-events";
const VERSION = 1;
const PENDING = "pending";
const STATE = "state";
const BY_SESSION = "by-session";
const POLICY_LOST_CODES = new Set(["LOCAL_EVENT_REQUIRED", "POLICY_CONFLICT"]);
const TIMESTAMP_OUT_OF_RANGE = "EVENT_TIMESTAMP_OUT_OF_RANGE";
const SEQUENCE_CONFLICT = "EVENT_SEQUENCE_CONFLICT";
/** Не больше стольких запросов за один проход: остальное отправит следующий тик. */
const MAX_REQUESTS_PER_SYNC = 60;

const contexts = new Map<string, SendContext>();
const inFlight = new Map<string, Promise<number>>();
const retryAt = new Map<string, number>();

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function withDatabase<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const request = indexedDB.open(DB, VERSION);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains(PENDING)) {
      db.createObjectStore(PENDING, { keyPath: ["sessionId", "seq"] }).createIndex(BY_SESSION, "sessionId");
    }
    if (!db.objectStoreNames.contains(STATE)) db.createObjectStore(STATE, { keyPath: "sessionId" });
  };
  const db = await result(request);
  try {
    return await work(db);
  } finally {
    db.close();
  }
}

function localMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, Math.round(value)));

/** Из события детектора остаются тип и время; payload, confidence и прочее отбрасываются. */
export async function enqueueLocalEvent(sessionId: string, event: ClientEvent): Promise<PendingLocalEvent> {
  if (!(event.event_type in MODEL_VERSIONS)) throw new Error(`Event type is outside the local schema: ${event.event_type}`);
  const started = localMs(event.started_at) ?? Date.now();
  const ended = localMs(event.ended_at ?? null);
  const pending: Omit<PendingLocalEvent, "seq"> = {
    sessionId,
    event_type: event.event_type,
    local_started_ms: started,
    duration_ms: clamp(ended === null ? 0 : ended - started, MAX_DURATION_MS),
  };
  return withDatabase(async (db) => {
    const tx = db.transaction([PENDING, STATE], "readwrite");
    const stateStore = tx.objectStore(STATE);
    const state = (await result(stateStore.get(sessionId))) as LocalState | undefined;
    const seq = state?.next ?? 1;
    const queued: PendingLocalEvent = { ...pending, seq };
    tx.objectStore(PENDING).put(queued);
    stateStore.put({ sessionId, next: seq + 1 } satisfies LocalState);
    await done(tx);
    return queued;
  });
}

export async function pendingLocalEvents(sessionId: string): Promise<PendingLocalEvent[]> {
  return withDatabase(async (db) => {
    const tx = db.transaction(PENDING, "readonly");
    const items = (await result(tx.objectStore(PENDING).index(BY_SESSION).getAll(sessionId))) as PendingLocalEvent[];
    await done(tx);
    return items.sort((left, right) => left.seq - right.seq);
  });
}

export async function hasPendingLocalEvents(sessionId: string): Promise<boolean> {
  return (await pendingLocalEvents(sessionId)).length > 0;
}

async function removeUpTo(sessionId: string, lastSeq: number): Promise<void> {
  if (lastSeq < 1) return;
  await withDatabase(async (db) => {
    const tx = db.transaction(PENDING, "readwrite");
    const store = tx.objectStore(PENDING);
    const keys = await result(store.getAllKeys(IDBKeyRange.bound([sessionId, 0], [sessionId, lastSeq])));
    keys.forEach((key) => store.delete(key));
    await done(tx);
  });
}

async function removeOne(sessionId: string, seq: number): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction(PENDING, "readwrite");
    tx.objectStore(PENDING).delete([sessionId, seq]);
    await done(tx);
  });
}

async function putOne(event: PendingLocalEvent): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction(PENDING, "readwrite");
    tx.objectStore(PENDING).put(event);
    await done(tx);
  });
}

/** `next = max(local, lastConfirmed + 1)`: номера сервера никогда не переиспользуются. */
async function alignNext(sessionId: string, lastConfirmed: number): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction(STATE, "readwrite");
    const store = tx.objectStore(STATE);
    const state = (await result(store.get(sessionId))) as LocalState | undefined;
    store.put({ sessionId, next: Math.max(state?.next ?? 1, lastConfirmed + 1) } satisfies LocalState);
    await done(tx);
  });
}

/** Конфликт номеров (другое устройство, очищенное хранилище): очередь нумеруется заново. */
async function renumber(sessionId: string, start: number): Promise<PendingLocalEvent[]> {
  return withDatabase(async (db) => {
    const tx = db.transaction([PENDING, STATE], "readwrite");
    const store = tx.objectStore(PENDING);
    const items = ((await result(store.index(BY_SESSION).getAll(sessionId))) as PendingLocalEvent[]).sort(
      (left, right) => left.seq - right.seq,
    );
    items.forEach((item) => store.delete([sessionId, item.seq]));
    const renumbered = items.map((item, index) => ({ ...item, seq: start + index }));
    renumbered.forEach((item) => store.put(item));
    tx.objectStore(STATE).put({ sessionId, next: start + renumbered.length } satisfies LocalState);
    await done(tx);
    return renumbered;
  });
}

export function toLocalWire(event: PendingLocalEvent, context: SendContext): LocalWireEvent {
  return {
    client_id: `evt-${event.seq}`,
    seq: event.seq,
    event_type: event.event_type,
    offset_ms: event.offset_ms ?? clamp(event.local_started_ms + serverClockOffsetMs() - context.startedAtMs, MAX_OFFSET_MS),
    duration_ms: event.duration_ms,
    model_version: MODEL_VERSIONS[event.event_type],
    policy_version: context.policyVersion,
  };
}

async function readDetail(response: Response): Promise<ErrorDetail | null> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    return body && typeof body.detail === "object" && body.detail !== null && !Array.isArray(body.detail)
      ? (body.detail as ErrorDetail)
      : null;
  } catch {
    return null;
  }
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("Retry-After"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1_000 : 10_000;
}

/**
 * Состояние сервера при старте и восстановлении: часы, момент старта попытки, версия политики,
 * выравнивание нумерации. События с номером не больше подтверждённого сервером удаляются.
 */
export async function fetchLocalSyncState(sessionId: string, apiBaseUrl: string, fetcher: typeof fetch = fetch): Promise<LocalSyncState> {
  const sentAt = Date.now();
  const response = await fetcher(`${apiBaseUrl}/sessions/${sessionId}/sync-state`, {
    headers: { Accept: "application/json" },
    signal: requestSignal(PROCTORING_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Sync state failed: ${response.status}`);
  const state = (await response.json()) as LocalSyncState;
  syncServerClock(state.server_time, Date.now(), Date.now() - sentAt);
  const startedAtMs = localMs(state.started_at ?? null);
  if (!isLocalProfile(state.processing_profile) || state.policy_version !== POLICY_VERSIONS[state.processing_profile]) {
    contexts.delete(sessionId);
    throw new LocalPolicyLostError("POLICY_CONFLICT");
  }
  if (startedAtMs === null) contexts.delete(sessionId);
  else contexts.set(sessionId, { policyVersion: state.policy_version, startedAtMs });
  const lastConfirmed = state.last_confirmed_event_sequence ?? 0;
  await removeUpTo(sessionId, lastConfirmed);
  await alignNext(sessionId, lastConfirmed);
  return state;
}

async function performSync(sessionId: string, apiBaseUrl: string, fetcher: typeof fetch): Promise<number> {
  const blockedFor = (retryAt.get(sessionId) ?? 0) - Date.now();
  if (blockedFor > 0) throw new LocalOutboxRateLimitedError(blockedFor);
  let queue = await pendingLocalEvents(sessionId);
  if (!queue.length) return 0;
  // Старт попытки и версия политики известны только серверу: без них смещение не посчитать.
  if (!contexts.has(sessionId)) await fetchLocalSyncState(sessionId, apiBaseUrl, fetcher);
  const context = contexts.get(sessionId);
  if (!context) return 0;
  queue = await pendingLocalEvents(sessionId);
  let lastConfirmed = 0;
  let renumbered = false;
  const reclocked = new Set<number>();
  for (let requests = 0; requests < MAX_REQUESTS_PER_SYNC && queue.length; requests += 1) {
    let event = queue[0];
    const wire = toLocalWire(event, context);
    if (event.offset_ms === undefined) {
      event = { ...event, offset_ms: wire.offset_ms };
      await putOne(event);
    }
    const sentAt = Date.now();
    const response = await fetcher(`${apiBaseUrl}/sessions/${sessionId}/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(wire),
      signal: requestSignal(PROCTORING_REQUEST_TIMEOUT_MS),
    });
    if (response.ok) {
      const body = (await response.json()) as { last_confirmed_sequence?: number; server_time?: string };
      syncServerClock(body.server_time, Date.now(), Date.now() - sentAt);
      await removeOne(sessionId, event.seq);
      lastConfirmed = Math.max(lastConfirmed, event.seq, body.last_confirmed_sequence ?? 0);
      queue = queue.slice(1);
      continue;
    }
    if (response.status === 429) {
      const wait = retryAfterMs(response);
      retryAt.set(sessionId, Date.now() + wait);
      throw new LocalOutboxRateLimitedError(wait);
    }
    const detail = await readDetail(response);
    const code = detail?.code ?? "";
    if (POLICY_LOST_CODES.has(code)) {
      contexts.delete(sessionId);
      throw new LocalPolicyLostError(code);
    }
    if (response.status === 409 && code === SEQUENCE_CONFLICT && !renumbered && typeof detail?.last_confirmed_sequence === "number") {
      renumbered = true;
      queue = await renumber(sessionId, detail.last_confirmed_sequence + 1);
      continue;
    }
    if (response.status === 422) {
      if (code === TIMESTAMP_OUT_OF_RANGE && !reclocked.has(event.seq)) {
        // Часы устройства сбиты: перепривязка к серверу и один пересчёт смещения.
        reclocked.add(event.seq);
        syncServerClock(detail?.server_time, Date.now(), Date.now() - sentAt);
        const { offset_ms: _stale, ...unstamped } = event;
        await putOne(unstamped);
        queue = [unstamped, ...queue.slice(1)];
        continue;
      }
      // Событие нельзя принять (детектор отключён политикой, время вне окна попытки):
      // оно удаляется, очередь не блокируется и ничего дополнительно не сохраняется.
      await removeOne(sessionId, event.seq);
      queue = queue.slice(1);
      continue;
    }
    throw new Error(`Local event sync failed: ${response.status}`);
  }
  return lastConfirmed;
}

/** Отправляет очередь по одному событию. Параллельные вызовы для сессии делят один проход. */
export function syncLocalOutbox(sessionId: string, apiBaseUrl: string, fetcher: typeof fetch = fetch): Promise<number> {
  const running = inFlight.get(sessionId);
  if (running) return running;
  const task = performSync(sessionId, apiBaseUrl, fetcher).finally(() => {
    inFlight.delete(sessionId);
  });
  inFlight.set(sessionId, task);
  return task;
}

/** Удаляет локальный журнал сессии (после завершения попытки; общие компьютеры). */
export async function clearLocalSession(sessionId: string): Promise<void> {
  contexts.delete(sessionId);
  retryAt.delete(sessionId);
  await withDatabase(async (db) => {
    const tx = db.transaction([PENDING, STATE], "readwrite");
    const store = tx.objectStore(PENDING);
    const keys = await result(store.index(BY_SESSION).getAllKeys(sessionId));
    keys.forEach((key) => store.delete(key));
    tx.objectStore(STATE).delete(sessionId);
    await done(tx);
  });
}

/** Только для тестов. */
export function resetLocalOutboxState(): void {
  contexts.clear();
  inFlight.clear();
  retryAt.clear();
}
