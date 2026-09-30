/** Вызовы API консоли проктора (все — с таймаутом, B9). */
import { API_BASE, ApiError, api, apiFetch, isAbortError, toApiError } from "../../api";
import type { DownloadUrl, IdentityCheck, Incident } from "../../lib/types";
import type { ProctorMessage, SessionEvent, SessionTerminateResult } from "../../lib/types/proctoring";
import { requestSignal } from "../../proctoring/net";
import type { MonitorSession } from "./proctoringMode";

export type SessionSort = "risk" | "name" | "status" | "created";

function withSignal(signal?: AbortSignal): AbortSignal {
  return requestSignal(undefined, signal);
}

/** Список с общим числом строк из `X-Total-Count` (сервер отдаёт страницу). */
export interface Page<T> {
  items: T[];
  total: number;
}

async function fetchPage<T>(path: string, signal?: AbortSignal): Promise<Page<T>> {
  let response: Response;
  try {
    response = await apiFetch(`${API_BASE}${path}`, { headers: { Accept: "application/json" }, signal: withSignal(signal) });
  } catch (cause) {
    if (cause instanceof ApiError || isAbortError(cause)) throw cause;
    throw new ApiError(0, cause instanceof Error ? cause.message : "Network error", { code: "NETWORK" });
  }
  if (!response.ok) throw await toApiError(response);
  const items = (await response.json()) as T[];
  const total = Number(response.headers.get("X-Total-Count"));
  return { items, total: Number.isFinite(total) && total >= items.length ? total : items.length };
}

export const EXAM_SESSIONS_LIMIT = 1000;

export function fetchExamSessions(examId: string, sort: SessionSort, signal?: AbortSignal): Promise<Page<MonitorSession>> {
  return fetchPage<MonitorSession>(`/exams/${examId}/sessions?sort=${sort}&limit=${EXAM_SESSIONS_LIMIT}`, signal);
}

export interface IncidentFilters {
  status: string;
  eventType: string;
  kind: string;
  escalated: "" | "true" | "false";
  examId: string;
}

export function fetchIncidentQueue(
  filters: IncidentFilters,
  limit: number,
  signal?: AbortSignal,
): Promise<Page<Incident>> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (filters.status) query.set("status", filters.status);
  if (filters.eventType) query.set("event_type", filters.eventType);
  if (filters.kind) query.set("kind", filters.kind);
  if (filters.escalated) query.set("escalated", filters.escalated);
  if (filters.examId) query.set("exam_id", filters.examId);
  return fetchPage<Incident>(`/incidents?${query.toString()}`, signal);
}

export function fetchSessionEvents(sessionId: string, types: string, signal?: AbortSignal): Promise<SessionEvent[]> {
  const query = types ? `?types=${encodeURIComponent(types)}` : "";
  return api<SessionEvent[]>(`/sessions/${sessionId}/events${query}`, { signal: withSignal(signal) });
}

export function requestEvidenceUrl(sessionId: string, evidenceId: string): Promise<DownloadUrl> {
  return api<DownloadUrl>(`/sessions/${sessionId}/evidence/${evidenceId}/download-url`, { method: "POST", signal: withSignal() });
}

export function requestIdentityUrl(sessionId: string, checkId: string): Promise<DownloadUrl> {
  return api<DownloadUrl>(`/sessions/${sessionId}/identity-checks/${checkId}/download-url`, { method: "POST", signal: withSignal() });
}

/** Эталон лица студента сессии (снят при первом входе) — для сравнения со снимком. */
export function requestReferenceUrl(sessionId: string): Promise<DownloadUrl> {
  return api<DownloadUrl>(`/sessions/${sessionId}/identity-reference/download-url`, { method: "POST", signal: withSignal() });
}

export function reviewIdentity(sessionId: string, checkId: string, decision: "VERIFIED" | "REJECTED", rationale: string): Promise<IdentityCheck> {
  return api<IdentityCheck>(`/sessions/${sessionId}/identity-checks/${checkId}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, rationale }),
    signal: withSignal(),
  });
}

export function fetchMessages(sessionId: string, signal?: AbortSignal): Promise<ProctorMessage[]> {
  return api<ProctorMessage[]>(`/sessions/${sessionId}/messages`, { signal: withSignal(signal) });
}

export function sendMessage(sessionId: string, body: string): Promise<ProctorMessage> {
  return api<ProctorMessage>(`/sessions/${sessionId}/messages`, { method: "POST", body: JSON.stringify({ body }), signal: withSignal() });
}

export function createManualIncident(sessionId: string, title: string, severity: string, note: string): Promise<Incident> {
  return api<Incident>(`/sessions/${sessionId}/incidents`, {
    method: "POST",
    body: JSON.stringify({ title, severity, note }),
    signal: withSignal(),
  });
}

export function terminateSession(sessionId: string, reason: string): Promise<SessionTerminateResult> {
  return api<SessionTerminateResult>(`/sessions/${sessionId}/terminate`, {
    method: "POST",
    body: JSON.stringify({ reason }),
    signal: withSignal(),
  });
}
