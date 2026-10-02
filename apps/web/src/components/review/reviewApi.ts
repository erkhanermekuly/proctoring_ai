/** Вызовы API экрана «Разбор сессий» (apps/api/app/review_api.py + общие эндпоинты сессии). */
import { API_BASE, ApiError, api, apiFetch, isAbortError, toApiError, type UserGroupRef } from "../../api";
import { requestRaw, saveBlob } from "../../lib/exams/http";
import type { Evidence, Incident } from "../../lib/types";
import type { SessionEvent } from "../../lib/types/proctoring";
import { uuid } from "../../lib/uuid";
import { requestSignal } from "../../proctoring/net";
import { fetchSessionEvents, type Page } from "../monitoring/monitoringApi";

export type ReviewBucket = "needs_review" | "inconclusive" | "escalated" | "resolved" | "all";
export const REVIEW_BUCKETS: readonly ReviewBucket[] = ["needs_review", "inconclusive", "escalated", "resolved", "all"];

export interface ReviewCounts {
  total: number;
  pending: number;
  needs_review: number;
  inconclusive: number;
  confirmed: number;
  rejected: number;
  resolved: number;
  appealed: number;
  escalated: number;
  technical: number;
}

export interface ReviewSessionRow {
  session_id: string;
  exam_id: string;
  exam_title: string;
  exam_starts_at: string;
  student_id: string;
  student_name: string;
  groups: UserGroupRef[];
  attempt_number: number;
  session_status: string;
  started_at: string | null;
  submitted_at: string | null;
  risk_score: number | null;
  proctoring_mode: string;
  matched_incidents: number;
  counts: ReviewCounts;
  top_severity: string | null;
  top_event_type: string | null;
  last_incident_at: string | null;
}

export interface ReviewDecision {
  incident_id: string;
  decision: string;
  rationale: string;
  reviewer_id: string;
  reviewer_name: string | null;
  created_at: string;
}

export interface ReviewSessionDetail extends ReviewSessionRow {
  exam_ends_at: string;
  duration_minutes: number;
  server_deadline: string | null;
  risk_profile: string | null;
  grading_status: string | null;
  score_visible: boolean;
  score_earned: number | null;
  score_possible: number | null;
  decisions: ReviewDecision[];
}

export interface ReviewQueueFilters {
  bucket: ReviewBucket;
  examId: string;
  eventType: string;
}

export async function fetchReviewQueue(filters: ReviewQueueFilters, limit: number, signal?: AbortSignal): Promise<Page<ReviewSessionRow>> {
  const query = new URLSearchParams({ bucket: filters.bucket, limit: String(limit) });
  if (filters.examId) query.set("exam_id", filters.examId);
  if (filters.eventType) query.set("event_type", filters.eventType);
  let response: Response;
  try {
    response = await apiFetch(`${API_BASE}/review/sessions?${query.toString()}`, {
      headers: { Accept: "application/json" },
      signal: requestSignal(undefined, signal),
    });
  } catch (cause) {
    if (cause instanceof ApiError || isAbortError(cause)) throw cause;
    throw new ApiError(0, cause instanceof Error ? cause.message : "Network error", { code: "NETWORK" });
  }
  if (!response.ok) throw await toApiError(response);
  const items = (await response.json()) as ReviewSessionRow[];
  const total = Number(response.headers.get("X-Total-Count"));
  return { items, total: Number.isFinite(total) && total >= items.length ? total : items.length };
}

export interface SessionReviewData {
  detail: ReviewSessionDetail;
  incidents: Incident[];
  events: SessionEvent[];
  evidence: Evidence[];
  /** Фрагменты полной записи попытки по времени (пусто — запись не велась или недоступна). */
  recording: Evidence[];
}

/** Всё для экрана разбора одной попытки: сводка, инциденты, события и записи. */
export async function fetchSessionReview(sessionId: string, signal?: AbortSignal): Promise<SessionReviewData> {
  const options = () => ({ signal: requestSignal(undefined, signal) });
  const [detail, incidents, events, evidence, recording] = await Promise.all([
    api<ReviewSessionDetail>(`/review/sessions/${sessionId}`, options()),
    api<Incident[]>(`/sessions/${sessionId}/incidents`, options()),
    fetchSessionEvents(sessionId, "", signal),
    api<Evidence[]>(`/sessions/${sessionId}/evidence`, options()),
    // Запись — дополнение: без неё разбор работает по клипам событий.
    api<Evidence[]>(`/sessions/${sessionId}/recording`, options()).catch(() => [] as Evidence[]),
  ]);
  return { detail, incidents, events, evidence, recording };
}

export type Decision = "CONFIRMED" | "REJECTED" | "INCONCLUSIVE";

/** Решение по инциденту (ключ идемпотентности на отправку). */
export function reviewIncident(incidentId: string, decision: Decision, rationale: string, idempotencyKey: string = uuid()): Promise<unknown> {
  return api(`/incidents/${incidentId}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, rationale: rationale.trim(), idempotency_key: idempotencyKey }),
    signal: requestSignal(),
  });
}

/** Протокол разбора (CSV): инциденты по времени с последним решением и его автором. */
export async function downloadProtocol(sessionId: string): Promise<void> {
  const response = await requestRaw(`/review/sessions/${sessionId}/protocol.csv`, { headers: { Accept: "text/csv" } });
  saveBlob(await response.blob(), `review-protocol-${sessionId}.csv`);
}
