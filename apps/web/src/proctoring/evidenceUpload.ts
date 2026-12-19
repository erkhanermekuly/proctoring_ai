/**
 * Очередь повторной загрузки evidence (IndexedDB).
 *
 * На диске хранится только шифротекст AES-GCM + IV; ключ — non-extractable `CryptoKey`
 * в отдельном object store той же базы (CryptoKey поддерживает structured clone).
 * Расшифровка выполняется только внутри `flush()` непосредственно перед вызовом `upload`.
 * Транзакции IndexedDB никогда не пересекают сетевой `await`: результат загрузки
 * фиксируется отдельной транзакцией уже после завершения `upload`.
 */
export interface EvidenceUploadMeta {
  id: string;
  sessionId: string;
  /** MIME контейнера (`video/webm`, `video/mp4`, ...); по умолчанию берётся из Blob. */
  contentType?: string;
  startedAt?: string;
  endedAt?: string;
  triggerIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface EvidenceUploadRequest extends EvidenceUploadMeta {
  payload: Blob;
}

export interface EvidenceUploadJobInfo extends EvidenceUploadMeta {
  contentType: string;
  attempts: number;
  nextAttemptAt: number;
  sizeBytes: number;
  createdAt: number;
}

export interface EvidenceUploadJob extends EvidenceUploadJobInfo {
  payload: Blob;
}

interface StoredJob extends EvidenceUploadJobInfo {
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

interface StoredKey {
  id: string;
  key: CryptoKey;
}

const DATABASE_NAME = "proctoring-evidence";
const DATABASE_VERSION = 2;
const STORE_NAME = "upload-queue";
const KEY_STORE = "keys";
const KEY_ID = "evidence-upload";
const MAX_BACKOFF_MS = 60_000;

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function completed(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function openQueue(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
  request.onupgradeneeded = () => {
    const database = request.result;
    // v1 хранила расшифрованные Blob — такие записи несовместимы с новым форматом.
    if (database.objectStoreNames.contains(STORE_NAME)) database.deleteObjectStore(STORE_NAME);
    database.createObjectStore(STORE_NAME, { keyPath: "id" });
    if (!database.objectStoreNames.contains(KEY_STORE)) database.createObjectStore(KEY_STORE, { keyPath: "id" });
  };
  return result(request);
}

/**
 * Одна выгрузка за раз на вкладку (таймер, `online`, захват клипа и фоновая досылка
 * вызывают flush параллельно): иначе один клип загружался бы дважды.
 */
let activeFlush: Promise<number> | null = null;

type AttemptOutcome =
  | { kind: "uploaded" }
  | { kind: "undecryptable" }
  | { kind: "failed"; retryAfterMs?: number };

function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (attempts - 1));
}

function stripCiphertext(stored: StoredJob): EvidenceUploadJobInfo {
  const { iv: _iv, ciphertext: _ciphertext, ...info } = stored;
  return info;
}

export class EvidenceUploadQueue {
  private key: CryptoKey | null = null;

  async enqueue(job: EvidenceUploadRequest): Promise<void> {
    const database = await openQueue();
    try {
      const key = await this.loadKey(database);
      const { payload, ...meta } = job;
      const data = await payload.arrayBuffer();
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
      const stored: StoredJob = {
        ...meta,
        contentType: meta.contentType ?? (payload.type || "video/webm"),
        attempts: 0,
        nextAttemptAt: 0,
        sizeBytes: data.byteLength,
        createdAt: Date.now(),
        iv,
        ciphertext,
      };
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      if (!(await result(store.get(job.id)))) store.put(stored);
      await completed(transaction);
    } finally {
      database.close();
    }
  }

  /**
   * Пытается загрузить все задания, у которых наступило `nextAttemptAt`.
   * Успех удаляет задание, ошибка `upload` увеличивает `attempts` и сдвигает `nextAttemptAt`
   * (экспоненциально, до 60 с). Возвращает число успешных загрузок.
   *
   * `accepts` отбирает задания до расшифровки: задание, которое политика обработки отправлять
   * не разрешает (другая попытка, неизвестная политика, origin LOCAL_ONLY), не расшифровывается,
   * не отправляется и не меняется — старая очередь остаётся на устройстве как есть.
   */
  flush(
    upload: (job: EvidenceUploadJob) => Promise<void>,
    now = Date.now(),
    accepts: (job: EvidenceUploadJobInfo) => boolean = () => true,
  ): Promise<number> {
    if (activeFlush) return activeFlush;
    const task = this.runFlush(upload, now, accepts).finally(() => {
      if (activeFlush === task) activeFlush = null;
    });
    activeFlush = task;
    return task;
  }

  /** Число заданий (всех или одной сессии) — для решения о досылке и очистке. */
  async count(sessionId?: string): Promise<number> {
    const jobs = await this.list();
    return sessionId ? jobs.filter((job) => job.sessionId === sessionId).length : jobs.length;
  }

  /** Удаляет задания сессии (после завершения и истечения окна поздней загрузки). */
  async removeSession(sessionId: string): Promise<void> {
    const database = await openQueue();
    try {
      const jobs = await this.readAll(database);
      const transaction = database.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      jobs.filter((job) => job.sessionId === sessionId).forEach((job) => store.delete(job.id));
      await completed(transaction);
    } finally {
      database.close();
    }
  }

  private async runFlush(
    upload: (job: EvidenceUploadJob) => Promise<void>,
    now: number,
    accepts: (job: EvidenceUploadJobInfo) => boolean,
  ): Promise<number> {
    const database = await openQueue();
    try {
      const key = await this.loadKey(database);
      const jobs = await this.readAll(database);
      let succeeded = 0;
      for (const stored of jobs) {
        if (stored.nextAttemptAt > now || !accepts(stripCiphertext(stored))) continue;
        const outcome = await this.attempt(stored, key, upload);
        // Транзакция открывается только после сетевого await: readwrite-транзакция,
        // открытая до `await upload(job)`, автоматически завершается и последующие
        // delete/put бросают InvalidStateError.
        const transaction = database.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);
        if (outcome.kind === "uploaded" || outcome.kind === "undecryptable") {
          store.delete(stored.id);
          if (outcome.kind === "uploaded") succeeded += 1;
        } else if (await result(store.get(stored.id))) {
          const attempts = stored.attempts + 1;
          // Retry-After (429) сервера важнее собственного backoff.
          const delay = Math.max(backoffMs(attempts), outcome.retryAfterMs ?? 0);
          store.put({ ...stored, attempts, nextAttemptAt: now + delay } satisfies StoredJob);
        }
        await completed(transaction);
        // Сервер попросил подождать: остальные задания этого прохода не отправляются.
        if (outcome.kind === "failed" && outcome.retryAfterMs) break;
      }
      return succeeded;
    } finally {
      database.close();
    }
  }

  /** Метаданные заданий без содержимого (ни шифротекста, ни расшифрованных данных). */
  async list(): Promise<EvidenceUploadJobInfo[]> {
    const database = await openQueue();
    try {
      return (await this.readAll(database)).map(stripCiphertext);
    } finally {
      database.close();
    }
  }

  private async attempt(
    stored: StoredJob,
    key: CryptoKey,
    upload: (job: EvidenceUploadJob) => Promise<void>,
  ): Promise<AttemptOutcome> {
    let plaintext: ArrayBuffer;
    try {
      plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: stored.iv }, key, stored.ciphertext);
    } catch {
      // Ключ не совпадает с данными (база пересоздана) — задание невозможно восстановить.
      return { kind: "undecryptable" };
    }
    try {
      await upload({ ...stripCiphertext(stored), payload: new Blob([plaintext], { type: stored.contentType }) });
      return { kind: "uploaded" };
    } catch (error) {
      const retryAfter = (error as { retryAfter?: unknown } | null)?.retryAfter;
      return { kind: "failed", retryAfterMs: typeof retryAfter === "number" && retryAfter > 0 ? retryAfter * 1_000 : undefined };
    }
  }

  private async readAll(database: IDBDatabase): Promise<StoredJob[]> {
    const transaction = database.transaction(STORE_NAME, "readonly");
    const jobs = (await result(transaction.objectStore(STORE_NAME).getAll())) as StoredJob[];
    await completed(transaction);
    return jobs;
  }

  private async loadKey(database: IDBDatabase): Promise<CryptoKey> {
    if (this.key) return this.key;
    // Кандидат создаётся до открытия транзакции: `generateKey` — внешний await, который
    // завершил бы транзакцию. Если ключ уже сохранён другой вкладкой, побеждает он.
    const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const transaction = database.transaction(KEY_STORE, "readwrite");
    const store = transaction.objectStore(KEY_STORE);
    const existing = (await result(store.get(KEY_ID))) as StoredKey | undefined;
    if (!existing) store.put({ id: KEY_ID, key: candidate } satisfies StoredKey);
    await completed(transaction);
    this.key = existing?.key ?? candidate;
    return this.key;
  }
}
