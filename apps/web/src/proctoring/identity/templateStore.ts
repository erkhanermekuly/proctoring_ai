/**
 * Защищённое хранилище локальной сверки личности (план, P0-04). В IndexedDB origin лежат:
 *
 * - шаблон лица, зашифрованный AES-GCM ключом, который создан неизвлекаемым (`extractable:
 *   false`) и не может быть прочитан или выгружен — ни скриптом, ни на сервер;
 * - ключевая пара устройства ECDSA P-256 с неизвлекаемым закрытым ключом: сервер знает только
 *   открытый ключ и по подписи узнаёт то же устройство.
 *
 * У шаблона ограниченный срок жизни: просроченный или снятый другой версией модели шаблон
 * удаляется при первом обращении. Шаблон привязан к владельцу (учётной записи) и к версии
 * модели через дополнительные данные шифрования.
 */
import { isEmbedding } from "./embedding";
import { EMBEDDING_SIZE, IDENTITY_MODEL_VERSION } from "./identityModel";

const DB = "proctoring-identity";
const VERSION = 1;
const KEYS = "keys";
const TEMPLATES = "templates";

export interface TemplateStatus {
  owner: string;
  /** Регистрация устройства на сервере, к которой относится шаблон (после POST). */
  enrollmentId: string | null;
  modelVersion: string;
  createdAt: number;
  expiresAt: number;
}

interface TemplateRecord extends TemplateStatus {
  iv: Uint8Array;
  sealed: ArrayBuffer;
}

interface KeyRecord {
  name: string;
  key?: CryptoKey;
  publicKey?: CryptoKey;
  privateKey?: CryptoKey;
}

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
    if (!db.objectStoreNames.contains(KEYS)) db.createObjectStore(KEYS, { keyPath: "name" });
    if (!db.objectStoreNames.contains(TEMPLATES)) db.createObjectStore(TEMPLATES, { keyPath: "owner" });
  };
  const db = await result(request);
  try {
    return await work(db);
  } finally {
    db.close();
  }
}

async function readKey(name: string): Promise<KeyRecord | undefined> {
  return withDatabase(async (db) => {
    const tx = db.transaction(KEYS, "readonly");
    const record = (await result(tx.objectStore(KEYS).get(name))) as KeyRecord | undefined;
    await done(tx);
    return record;
  });
}

/** Сохраняет ключ, если его ещё нет; возвращает тот, что остался в хранилище (гонка вкладок). */
async function keepKey(record: KeyRecord): Promise<KeyRecord> {
  return withDatabase(async (db) => {
    const tx = db.transaction(KEYS, "readwrite");
    const store = tx.objectStore(KEYS);
    const existing = (await result(store.get(record.name))) as KeyRecord | undefined;
    if (!existing) store.put(record);
    await done(tx);
    return existing ?? record;
  });
}

async function sealingKey(): Promise<CryptoKey> {
  const stored = await readKey("seal");
  if (stored?.key) return stored.key;
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return (await keepKey({ name: "seal", key })).key!;
}

async function deviceKeys(): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }> {
  const stored = await readKey("device");
  if (stored?.publicKey && stored.privateKey) return { publicKey: stored.publicKey, privateKey: stored.privateKey };
  // extractable=false: закрытый ключ нельзя экспортировать; открытый экспортируется всегда.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const kept = await keepKey({ name: "device", publicKey: pair.publicKey, privateKey: pair.privateKey });
  return { publicKey: kept.publicKey!, privateKey: kept.privateKey! };
}

export function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Открытый ключ устройства (SubjectPublicKeyInfo, base64url) — единственное, что видит сервер. */
export async function devicePublicKey(): Promise<string> {
  return base64Url(await crypto.subtle.exportKey("spki", (await deviceKeys()).publicKey));
}

export async function deviceFingerprint(): Promise<string> {
  const spki = await crypto.subtle.exportKey("spki", (await deviceKeys()).publicKey);
  const digest = await crypto.subtle.digest("SHA-256", spki);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Подпись вызова сервера ключом устройства: r‖s, base64url. */
export async function signChallenge(challenge: string): Promise<string> {
  const { privateKey } = await deviceKeys();
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(challenge));
  return base64Url(signature);
}

function additionalData(owner: string, modelVersion: string): Uint8Array {
  return new TextEncoder().encode(`${owner}\n${modelVersion}`);
}

async function readTemplate(owner: string): Promise<TemplateRecord | null> {
  const record = await withDatabase(async (db) => {
    const tx = db.transaction(TEMPLATES, "readonly");
    const found = (await result(tx.objectStore(TEMPLATES).get(owner))) as TemplateRecord | undefined;
    await done(tx);
    return found ?? null;
  });
  if (!record) return null;
  if (record.expiresAt <= Date.now() || record.modelVersion !== IDENTITY_MODEL_VERSION) {
    await deleteTemplate(owner);
    return null;
  }
  return record;
}

/** Шифрует и сохраняет шаблон владельца; прежний шаблон заменяется. */
export async function saveTemplate(owner: string, template: Float32Array, ttlMs: number): Promise<TemplateStatus> {
  if (!isEmbedding(template) || !(ttlMs > 0)) throw new Error("Template cannot be stored");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new Uint8Array(template.buffer.slice(template.byteOffset, template.byteOffset + template.byteLength));
  const key = await sealingKey();
  let sealed: ArrayBuffer;
  try {
    sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: additionalData(owner, IDENTITY_MODEL_VERSION) as BufferSource },
      key,
      plain,
    );
  } finally {
    plain.fill(0);
  }
  const now = Date.now();
  const record: TemplateRecord = {
    owner,
    enrollmentId: null,
    modelVersion: IDENTITY_MODEL_VERSION,
    createdAt: now,
    expiresAt: now + ttlMs,
    iv,
    sealed,
  };
  await withDatabase(async (db) => {
    const tx = db.transaction(TEMPLATES, "readwrite");
    tx.objectStore(TEMPLATES).put(record);
    await done(tx);
  });
  return status(record);
}

function status(record: TemplateRecord): TemplateStatus {
  const { owner, enrollmentId, modelVersion, createdAt, expiresAt } = record;
  return { owner, enrollmentId, modelVersion, createdAt, expiresAt };
}

/** Сведения о шаблоне без расшифровки; просроченный шаблон удаляется. */
export async function templateStatus(owner: string): Promise<TemplateStatus | null> {
  const record = await readTemplate(owner);
  return record ? status(record) : null;
}

/** Привязывает шаблон к регистрации устройства на сервере и к её сроку действия. */
export async function bindEnrollment(owner: string, enrollmentId: string, expiresAt?: number): Promise<TemplateStatus | null> {
  return withDatabase(async (db) => {
    const tx = db.transaction(TEMPLATES, "readwrite");
    const store = tx.objectStore(TEMPLATES);
    const record = (await result(store.get(owner))) as TemplateRecord | undefined;
    if (record) {
      record.enrollmentId = enrollmentId;
      if (expiresAt !== undefined) record.expiresAt = Math.min(record.expiresAt, expiresAt);
      store.put(record);
    }
    await done(tx);
    return record ? status(record) : null;
  });
}

/** Расшифрованный шаблон владельца или null (нет, просрочен, повреждён, чужой ключ). */
export async function openTemplate(owner: string): Promise<Float32Array | null> {
  const record = await readTemplate(owner);
  if (!record) return null;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: record.iv as BufferSource, additionalData: additionalData(owner, record.modelVersion) as BufferSource },
      await sealingKey(),
      record.sealed,
    );
    if (plain.byteLength !== EMBEDDING_SIZE * 4) return null;
    return new Float32Array(plain);
  } catch {
    return null;
  }
}

export async function deleteTemplate(owner: string): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction(TEMPLATES, "readwrite");
    tx.objectStore(TEMPLATES).delete(owner);
    await done(tx);
  });
}

/** Удаляет с устройства все шаблоны и ключи: устройство придётся регистрировать заново. */
export async function resetDevice(): Promise<void> {
  await withDatabase(async (db) => {
    const tx = db.transaction([KEYS, TEMPLATES], "readwrite");
    tx.objectStore(KEYS).clear();
    tx.objectStore(TEMPLATES).clear();
    await done(tx);
  });
}
