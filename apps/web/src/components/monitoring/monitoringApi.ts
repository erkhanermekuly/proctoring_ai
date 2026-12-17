/** Вызовы API консоли проктора (все — с таймаутом, B9). */
import { API_BASE, ApiError, api, apiFetch, isAbortError, toApiError } from "../../api";
import type { DownloadUrl } from "../../lib/types";
import type { SessionEvent } from "../../lib/types/proctoring";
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

export async function fetchPage<T>(path: string, signal?: AbortSignal): Promise<Page<T>> {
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

export function fetchSessionEvents(sessionId: string, types: string, signal?: AbortSignal): Promise<SessionEvent[]> {
  const query = types ? `?types=${encodeURIComponent(types)}` : "";
  return api<SessionEvent[]>(`/sessions/${sessionId}/events${query}`, { signal: withSignal(signal) });
}

export function requestEvidenceUrl(sessionId: string, evidenceId: string): Promise<DownloadUrl> {
  return api<DownloadUrl>(`/sessions/${sessionId}/evidence/${evidenceId}/download-url`, { method: "POST", signal: withSignal() });
}
