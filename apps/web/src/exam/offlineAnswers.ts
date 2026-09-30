import { ANSWER_VALUE_MAX_BYTES } from "../lib/types/delivery";
import { uuid } from "../lib/uuid";
import { isPositiveInteger } from "./attemptRules";

/**
 * Локальная очередь автосохранения ответов (IndexedDB), docs/api/contracts.md.
 *
 * - Одна запись на `(sessionId, questionId)`: повторное редактирование перезаписывает
 *   значение. Idempotency key сохраняется только при неизменном значении — сервер отвергает
 *   повторное использование ключа с другим значением.
 * - Подтверждённые сервером версии хранятся в отдельном хранилище `versions`: новая правка
 *   всегда строится на последней известной версии, даже если интерфейс ещё не обновился.
 * - Ответ 200 удаляет запись только если её ключ совпадает с отправленным. Правка, сделанная
 *   пока запрос был в полёте, перебазируется на подтверждённую версию и уходит следующим
 *   проходом (раньше она удалялась и терялась).
 * - Окончательные отказы (4xx, кроме конфликта версии) помечают запись `error` и больше не
 *   отправляются, пока значение не изменится; слишком большое значение отклоняется сразу.
 */
export interface PendingAnswer {
  sessionId: string;
  questionId: string;
  value: unknown;
  expectedVersion: number;
  idempotencyKey: string;
  clientTimestamp: string;
  /** 409 ANSWER_VERSION_CONFLICT: запись ждёт решения через `resolveConflict`. */
  conflict: boolean;
  serverVersion?: number;
  /** Окончательный отказ (код ошибки API или ANSWER_TOO_LARGE): запись не отправляется. */
  error?: string;
  /** Поле `reason` ответа 422 ANSWER_INVALID. */
  errorReason?: string;
}

export interface ConfirmedAnswer {
  question_id: string;
  value: unknown;
  version: number;
  server_timestamp: string;
}

export interface AnswerConflict {
  questionId: string;
  currentVersion: number;
}

export interface RejectedAnswer {
  questionId: string;
  code: string;
  reason?: string;
}

export interface SyncAnswersResult {
  confirmed: ConfirmedAnswer[];
  conflicts: AnswerConflict[];
  rejected: RejectedAnswer[];
  /** Записи, которые ещё нужно отправить (правки, сделанные во время синхронизации). */
  remaining: number;
}

interface KnownVersion {
  sessionId: string;
  questionId: string;
  version: number;
}

const DATABASE_NAME = "proctoring-exam";
const DATABASE_VERSION = 3;
const LEGACY_STORE_NAME = "pending-answers";
const STORE_NAME = "answers";
const VERSIONS_STORE = "versions";
const SESSION_INDEX = "by-session";
const VERSION_CONFLICT = "ANSWER_VERSION_CONFLICT";
const KEY_REUSED = "IDEMPOTENCY_KEY_REUSED";
export const ANSWER_TOO_LARGE = "ANSWER_TOO_LARGE";
/** Предел размера `value` в JSON по умолчанию — как у сервера (64 КБ). */
export const MAX_VALUE_BYTES = ANSWER_VALUE_MAX_BYTES;
/** Пределы, которые сервер сообщил для попыток (`exam.limits.answer_value_max_bytes`). */
const valueLimits = new Map<string, number>();

/** Запоминает предел размера ответа попытки по данным сервера; некорректное значение — предел по умолчанию. */
export function setAnswerValueLimit(sessionId: string, maxBytes: number | null | undefined): void {
  if (isPositiveInteger(maxBytes)) valueLimits.set(sessionId, maxBytes);
  else valueLimits.delete(sessionId);
}

/** Предел размера `value` попытки: сообщённый сервером, иначе MAX_VALUE_BYTES. */
export function answerValueLimit(sessionId: string): number {
  return valueLimits.get(sessionId) ?? MAX_VALUE_BYTES;
}
const REQUEST_TIMEOUT_MS = 15_000;
/** Статусы, при которых очередь останавливается и повторяется позже (сеть/сервер/авторизация). */
const RETRY_LATER_STATUSES = new Set([401, 408, 425, 429]);

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    // v1: запись на каждое редактирование с ключом idempotencyKey — несовместима с новой схемой.
    if (database.objectStoreNames.contains(LEGACY_STORE_NAME)) database.deleteObjectStore(LEGACY_STORE_NAME);
    if (!database.objectStoreNames.contains(STORE_NAME)) {
      const store = database.createObjectStore(STORE_NAME, { keyPath: ["sessionId", "questionId"] });
      store.createIndex(SESSION_INDEX, "sessionId", { unique: false });
    }
    if (!database.objectStoreNames.contains(VERSIONS_STORE)) {
      const store = database.createObjectStore(VERSIONS_STORE, { keyPath: ["sessionId", "questionId"] });
      store.createIndex(SESSION_INDEX, "sessionId", { unique: false });
    }
  };
  return requestResult(request);
}

type Stores = { answers: IDBObjectStore; versions: IDBObjectStore };

async function withStores<T>(mode: IDBTransactionMode, work: (stores: Stores) => Promise<T>): Promise<T> {
  const database = await openDatabase();
  try {
    const transaction = database.transaction([STORE_NAME, VERSIONS_STORE], mode);
    const done = transactionDone(transaction);
    const outcome = await work({
      answers: transaction.objectStore(STORE_NAME),
      versions: transaction.objectStore(VERSIONS_STORE),
    });
    await done;
    return outcome;
  } finally {
    database.close();
  }
}

/** Детерминированная сериализация для сравнения значений (порядок ключей объектов не важен). */
export function stableStringify(value: unknown): string {
  const normalise = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalise);
    if (item && typeof item === "object") {
      const source = item as Record<string, unknown>;
      return Object.keys(source)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = normalise(source[key]);
          return acc;
        }, {});
    }
    return item;
  };
  return JSON.stringify(normalise(value)) ?? "undefined";
}

/** Размер значения в байтах JSON (UTF-8), как его считает сервер. */
export function valueBytes(value: unknown): number {
  const text = JSON.stringify(value ?? null) ?? "null";
  return new TextEncoder().encode(text).length;
}

function sortByTimestamp(answers: PendingAnswer[]): PendingAnswer[] {
  return answers.sort((left, right) => left.clientTimestamp.localeCompare(right.clientTimestamp));
}

async function knownVersion(versions: IDBObjectStore, sessionId: string, questionId: string): Promise<number> {
  const known = (await requestResult(versions.get([sessionId, questionId]))) as KnownVersion | undefined;
  return known?.version ?? 0;
}

export async function saveAnswerLocally(
  sessionId: string,
  questionId: string,
  value: unknown,
  expectedVersion: number,
): Promise<PendingAnswer> {
  return withStores("readwrite", async ({ answers, versions }) => {
    const existing = (await requestResult(answers.get([sessionId, questionId]))) as PendingAnswer | undefined;
    if (existing && !existing.error && stableStringify(existing.value) === stableStringify(value)) return existing;
    const base = Math.max(expectedVersion, await knownVersion(versions, sessionId, questionId));
    const tooLarge = valueBytes(value) > answerValueLimit(sessionId);
    const pending: PendingAnswer = {
      sessionId,
      questionId,
      value,
      expectedVersion: existing?.conflict ? existing.expectedVersion : base,
      idempotencyKey: uuid(),
      clientTimestamp: new Date().toISOString(),
      conflict: existing?.conflict ?? false,
      ...(existing?.serverVersion !== undefined ? { serverVersion: existing.serverVersion } : {}),
      ...(tooLarge ? { error: ANSWER_TOO_LARGE } : {}),
    };
    answers.put(pending);
    return pending;
  });
}

export async function listPendingAnswers(sessionId: string): Promise<PendingAnswer[]> {
  return withStores("readonly", async ({ answers }) => {
    const records = (await requestResult(answers.index(SESSION_INDEX).getAll(sessionId))) as PendingAnswer[];
    return sortByTimestamp(records);
  });
}

function isSendable(answer: PendingAnswer): boolean {
  return !answer.conflict && !answer.error;
}

/** Ответ подтверждён: удалить запись, если это она же, иначе перебазировать новую правку. */
async function settleConfirmed(sent: PendingAnswer, saved: ConfirmedAnswer): Promise<void> {
  await withStores("readwrite", async ({ answers, versions }) => {
    const known = await knownVersion(versions, sent.sessionId, sent.questionId);
    versions.put({ sessionId: sent.sessionId, questionId: sent.questionId, version: Math.max(known, saved.version) });
    const current = (await requestResult(answers.get([sent.sessionId, sent.questionId]))) as PendingAnswer | undefined;
    if (!current) return;
    const sameValue = stableStringify(current.value) === stableStringify(saved.value);
    if (current.idempotencyKey === sent.idempotencyKey || (sameValue && !current.conflict)) {
      answers.delete([sent.sessionId, sent.questionId]);
      return;
    }
    if (!current.conflict) answers.put({ ...current, expectedVersion: Math.max(current.expectedVersion, saved.version) });
  });
}

/** Обновляет запись только если она не была изменена/удалена с момента чтения. */
async function updatePendingAnswer(answer: PendingAnswer, patch: Partial<PendingAnswer>): Promise<void> {
  await withStores("readwrite", async ({ answers }) => {
    const current = (await requestResult(answers.get([answer.sessionId, answer.questionId]))) as PendingAnswer | undefined;
    if (!current || current.idempotencyKey !== answer.idempotencyKey) return;
    answers.put({ ...current, ...patch });
  });
}

/**
 * Разрешение конфликта версий: `acceptServer` удаляет локальную запись, иначе локальное
 * значение перебазируется на `serverVersion` и отправляется с новым idempotency key.
 */
export async function resolveConflict(
  sessionId: string,
  questionId: string,
  acceptServer: boolean,
  serverVersion: number,
): Promise<void> {
  await withStores("readwrite", async ({ answers, versions }) => {
    versions.put({ sessionId, questionId, version: serverVersion });
    if (acceptServer) {
      answers.delete([sessionId, questionId]);
      return;
    }
    const current = (await requestResult(answers.get([sessionId, questionId]))) as PendingAnswer | undefined;
    if (!current) return;
    const { serverVersion: _serverVersion, error: _error, errorReason: _reason, ...rest } = current;
    answers.put({
      ...rest,
      expectedVersion: serverVersion,
      idempotencyKey: uuid(),
      clientTimestamp: new Date().toISOString(),
      conflict: false,
    } satisfies PendingAnswer);
  });
}

/** Запоминает серверные версии (например, из sync-state) как базу для следующих правок. */
export async function rememberServerVersions(sessionId: string, known: Record<string, number>): Promise<void> {
  await withStores("readwrite", async ({ versions }) => {
    for (const [questionId, version] of Object.entries(known)) {
      const current = await knownVersion(versions, sessionId, questionId);
      if (version > current) versions.put({ sessionId, questionId, version });
    }
  });
}

/** После сдачи: локальные ответы и версии этой попытки больше не нужны (общие ПК). */
export async function clearSessionAnswers(sessionId: string): Promise<void> {
  valueLimits.delete(sessionId);
  await withStores("readwrite", async ({ answers, versions }) => {
    for (const store of [answers, versions]) {
      const keys = await requestResult(store.index(SESSION_INDEX).getAllKeys(sessionId));
      for (const key of keys) store.delete(key);
    }
  });
}

async function readDetail(response: Response): Promise<Record<string, unknown> | string | null> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    const detail = body?.detail;
    if (typeof detail === "string") return detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) return detail as Record<string, unknown>;
    return null;
  } catch {
    return null;
  }
}

function requestSignal(): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  }
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  return controller.signal;
}

/**
 * Отправляет ожидающие ответы по одному (`PATCH /sessions/{id}/answers`), у каждого запроса
 * таймаут 15 с.
 * - 2xx: запись удаляется (или перебазируется, если её успели изменить), ответ — в `confirmed`;
 * - 409 `ANSWER_VERSION_CONFLICT`: запись помечается `conflict`, очередь идёт дальше;
 * - 409 `IDEMPOTENCY_KEY_REUSED`: ключ заменяется, запись уйдёт следующим проходом;
 * - прочие 4xx: запись помечается `error` (в `rejected`) и больше не отправляется;
 * - сетевая ошибка, таймаут, 5xx, 401/408/429: исключение — повторить позже.
 */
export async function syncPendingAnswers(
  sessionId: string,
  apiBaseUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<SyncAnswersResult> {
  const pending = await listPendingAnswers(sessionId);
  const confirmed: ConfirmedAnswer[] = [];
  const conflicts: AnswerConflict[] = [];
  const rejected: RejectedAnswer[] = [];
  for (const answer of pending) {
    if (answer.conflict) {
      conflicts.push({ questionId: answer.questionId, currentVersion: answer.serverVersion ?? 0 });
      continue;
    }
    if (answer.error) {
      rejected.push({ questionId: answer.questionId, code: answer.error, reason: answer.errorReason });
      continue;
    }
    const response = await fetcher(`${apiBaseUrl}/sessions/${sessionId}/answers`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      signal: requestSignal(),
      body: JSON.stringify({
        question_id: answer.questionId,
        value: answer.value,
        expected_version: answer.expectedVersion,
        idempotency_key: answer.idempotencyKey,
        client_timestamp: answer.clientTimestamp,
      }),
    });
    if (response.ok) {
      const saved = (await response.json()) as ConfirmedAnswer;
      await settleConfirmed(answer, saved);
      confirmed.push(saved);
      continue;
    }
    if (response.status >= 500 || RETRY_LATER_STATUSES.has(response.status)) {
      throw new Error(`Autosave failed with status ${response.status}`);
    }
    const detail = await readDetail(response);
    const code = typeof detail === "string" ? detail : typeof detail?.code === "string" ? detail.code : `HTTP_${response.status}`;
    if (response.status === 409 && code === VERSION_CONFLICT && detail && typeof detail === "object") {
      const currentVersion = typeof detail.current_version === "number" ? detail.current_version : 0;
      await updatePendingAnswer(answer, { conflict: true, serverVersion: currentVersion, error: undefined });
      conflicts.push({ questionId: answer.questionId, currentVersion });
      continue;
    }
    if (response.status === 409 && code === KEY_REUSED) {
      await updatePendingAnswer(answer, { idempotencyKey: uuid() });
      continue;
    }
    const finalCode = response.status === 413 ? ANSWER_TOO_LARGE : code;
    const reason = detail && typeof detail === "object" && typeof detail.reason === "string" ? detail.reason : undefined;
    await updatePendingAnswer(answer, { error: finalCode, errorReason: reason });
    rejected.push({ questionId: answer.questionId, code: finalCode, reason });
  }
  const remaining = (await listPendingAnswers(sessionId)).filter(isSendable).length;
  return { confirmed, conflicts, rejected, remaining };
}
