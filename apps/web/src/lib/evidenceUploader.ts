import { API_BASE, ApiError, api, apiFetch, toApiError } from "../api";
import { resolveConfirmedEvents } from "../proctoring/eventOutbox";
import { requestSignal } from "../proctoring/net";
import { isServerAssisted } from "../proctoring/sessionPolicy";
import {
  EvidenceUploadQueue,
  clearSessionEvents,
  flushEvents,
  hasPendingEvents,
  type EvidenceUploadJob,
} from "./proctoringCore";
import { sha256Hex } from "./sha256";
import { parseServerDate } from "./time";
import type { Evidence } from "./types";

const MAX_DURATION_MS = 60_000;
const MAX_SEGMENT_MS = 180_000;
const CLIENT_PREFIX = "c:";
const CREATE_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 120_000;
/** Отказы, которые не исправит повтор: задание удаляется, а не повторяется вечно. */
const DROP_CODES = new Set([
  "EVIDENCE_NOT_ACCEPTED",
  "EVIDENCE_DELETED",
  "EVIDENCE_IDEMPOTENCY_MISMATCH",
  "EVIDENCE_TOO_LARGE",
  "EVIDENCE_FORMAT_INVALID",
  "EVIDENCE_INTEGRITY_FAILED",
  "EVIDENCE_SIZE_MISMATCH",
  "RECORDING_DISABLED",
]);

/** Клип или сегмент записи не отправляется: origin или попытка работают в режиме LOCAL_ONLY. */
export class MediaDisabledError extends Error {
  constructor() {
    super("Media upload is disabled by the processing policy");
    this.name = "MediaDisabledError";
  }
}

/**
 * Медиа уходит на сервер только с origin серверной обработки и только для попытки, чья
 * замороженная политика известна этой вкладке и равна SERVER_ASSISTED. Неизвестная политика
 * (старая очередь другой попытки, потеря политики) закрывает отправку так же, как LOCAL_ONLY.
 */
export function mediaUploadAllowed(sessionId: string): boolean {
  return isServerAssisted(sessionId);
}

/** Отбор заданий очереди до расшифровки: чужие и запрещённые политикой не трогаются. */
export function uploadAccepted(job: { sessionId: string }): boolean {
  return mediaUploadAllowed(job.sessionId);
}

/** Событие-триггер ещё не подтверждено сервером: повторить позже (не ошибка клипа). */
export class EvidenceNotReadyError extends Error {
  constructor() {
    super("Evidence trigger is not confirmed yet");
    this.name = "EvidenceNotReadyError";
  }
}

function isDropped(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.code && DROP_CODES.has(error.code)) return true;
  // 422 EVIDENCE_TRIGGER_UNKNOWN: событие может быть ещё в пути — повторяем с backoff (BUG-05).
  if (error.code === "EVIDENCE_TRIGGER_UNKNOWN") return false;
  return error.status >= 400 && error.status < 500 && ![401, 403, 408, 409, 425, 429].includes(error.status);
}

/**
 * Клиентские id событий-триггеров → серверные id. Неподтверждённые события сначала
 * отправляются (flush outbox); если подтверждения всё ещё нет — задание ждёт следующей попытки.
 */
export async function resolveTriggerIds(sessionId: string, references: string[]): Promise<string[]> {
  const clientIds = references.filter((item) => item.startsWith(CLIENT_PREFIX)).map((item) => item.slice(2));
  const direct = references.filter((item) => !item.startsWith(CLIENT_PREFIX));
  if (!clientIds.length) return direct;
  let known = await resolveConfirmedEvents(sessionId, clientIds);
  if (clientIds.some((id) => !known.has(id))) {
    await flushEvents(sessionId).catch(() => undefined);
    known = await resolveConfirmedEvents(sessionId, clientIds);
  }
  if (clientIds.some((id) => !known.has(id))) throw new EvidenceNotReadyError();
  const resolved = clientIds.map((id) => known.get(id)).filter((id): id is string => typeof id === "string");
  return [...new Set([...direct, ...resolved])];
}

/**
 * Uploader passed to `EvidenceUploadQueue.flush`: registers the artifact with
 * `POST /sessions/{id}/evidence`, then streams the bytes with
 * `PUT /sessions/{id}/evidence/{evidence_id}/content`.
 */
export async function uploadEvidence(job: EvidenceUploadJob): Promise<void> {
  // Старое задание очереди (другая сборка, другой режим) остаётся на устройстве как есть.
  if (!mediaUploadAllowed(job.sessionId)) throw new MediaDisabledError();
  if (job.metadata?.kind === "RECORDING") return uploadSegment(job);
  const triggers = await resolveTriggerIds(job.sessionId, job.triggerIds ?? []);
  if (!triggers.length) return; // все триггеры в карантине: ссылаться не на что — клип не нужен
  const sha256 = await sha256Hex(job.payload);
  const startedMs = parseServerDate(job.startedAt);
  const endedMs = parseServerDate(job.endedAt);
  const hasWindow = !Number.isNaN(startedMs) && !Number.isNaN(endedMs) && endedMs > startedMs;
  const startedAt = hasWindow ? new Date(startedMs).toISOString() : new Date(job.createdAt - 14_000).toISOString();
  const endedAt = hasWindow ? new Date(endedMs).toISOString() : new Date(job.createdAt).toISOString();
  const durationMs = Math.min(MAX_DURATION_MS, Math.max(1, parseServerDate(endedAt) - parseServerDate(startedAt)));
  const codec = typeof job.metadata?.codec === "string" ? job.metadata.codec : "unknown";

  try {
    const created = await api<Evidence>(`/sessions/${job.sessionId}/evidence`, {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: job.id,
        media_type: job.contentType,
        codec,
        sha256,
        size_bytes: job.payload.size,
        duration_ms: durationMs,
        started_at: startedAt,
        ended_at: endedAt,
        trigger_event_ids: triggers,
      }),
      signal: requestSignal(CREATE_TIMEOUT_MS),
    });
    if (created.status === "AVAILABLE") return;
    const response = await apiFetch(`${API_BASE}/sessions/${job.sessionId}/evidence/${created.id}/content`, {
      method: "PUT",
      headers: { "Content-Type": job.contentType, "X-Content-Sha256": sha256 },
      body: job.payload,
      signal: requestSignal(UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw await toApiError(response);
  } catch (error) {
    if (isDropped(error)) {
      // Контракт или окно загрузки: повтор не поможет — задание удаляется.
      console.warn("evidence upload rejected", (error as ApiError).status, (error as ApiError).code ?? "");
      return;
    }
    throw error;
  }
}

/** Фрагмент полной записи: POST /sessions/{id}/recording, затем то же PUT …/content. */
async function uploadSegment(job: EvidenceUploadJob): Promise<void> {
  const sha256 = await sha256Hex(job.payload);
  const meta = job.metadata ?? {};
  const startedAt = job.startedAt ?? new Date(job.createdAt - 60_000).toISOString();
  const endedAt = job.endedAt ?? new Date(job.createdAt).toISOString();
  const span = parseServerDate(endedAt) - parseServerDate(startedAt);
  const durationMs = Math.min(MAX_SEGMENT_MS, Math.max(1, typeof meta.duration_ms === "number" ? meta.duration_ms : span));
  try {
    const created = await api<Evidence>(`/sessions/${job.sessionId}/recording`, {
      method: "POST",
      body: JSON.stringify({
        idempotency_key: job.id,
        media_type: job.contentType.startsWith("video/mp4") ? "video/mp4" : "video/webm",
        codec: typeof meta.codec === "string" && meta.codec.length >= 2 ? meta.codec : "unknown",
        sha256,
        size_bytes: job.payload.size,
        duration_ms: durationMs,
        started_at: startedAt,
        ended_at: endedAt,
        segment_index: typeof meta.segment_index === "number" ? meta.segment_index : 0,
      }),
      signal: requestSignal(CREATE_TIMEOUT_MS),
    });
    if (created.status === "AVAILABLE") return;
    const response = await apiFetch(`${API_BASE}/sessions/${job.sessionId}/evidence/${created.id}/content`, {
      method: "PUT",
      headers: { "Content-Type": job.contentType, "X-Content-Sha256": sha256 },
      body: job.payload,
      signal: requestSignal(UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw await toApiError(response);
  } catch (error) {
    if (isDropped(error)) {
      console.warn("recording upload rejected", (error as ApiError).status, (error as ApiError).code ?? "");
      return;
    }
    throw error;
  }
}

const DRAIN_INTERVAL_MS = 15_000;
const DRAIN_WINDOW_MS = 12 * 60_000;
const drains = new Set<string>();

/**
 * Досылка клипов и событий после остановки контроллера (сдача, завершение проктором):
 * сервер принимает клипы, снятые до сдачи, ещё 10 минут. Когда очередь сессии пуста,
 * локальные данные прокторинга сессии удаляются (общие компьютеры).
 */
export function drainEvidence(sessionId: string, queue: EvidenceUploadQueue = new EvidenceUploadQueue()): void {
  if (drains.has(sessionId) || !mediaUploadAllowed(sessionId)) return;
  drains.add(sessionId);
  const until = Date.now() + DRAIN_WINDOW_MS;
  const tick = async (): Promise<void> => {
    try {
      if (typeof navigator === "undefined" || navigator.onLine !== false) {
        await flushEvents(sessionId).catch(() => undefined);
        await queue.flush(uploadEvidence, undefined, uploadAccepted);
      }
      const remaining = await queue.count(sessionId);
      if (remaining === 0 && !(await hasPendingEvents(sessionId))) {
        await clearSessionEvents(sessionId);
        drains.delete(sessionId);
        return;
      }
    } catch {
      /* следующая попытка по таймеру */
    }
    if (Date.now() >= until) {
      drains.delete(sessionId);
      return;
    }
    setTimeout(() => void tick(), DRAIN_INTERVAL_MS);
  };
  void tick();
}
