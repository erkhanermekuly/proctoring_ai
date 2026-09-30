/** Вызовы API апелляций (с таймаутом). */
import { API_BASE, ApiError, api, apiFetch, isAbortError, toApiError } from "../../api";
import type { AppealDetail, AppealSummary, StudentIncident } from "../../lib/types/proctoring";
import { requestSignal } from "../../proctoring/net";

export async function fetchAppeals(status: string, limit: number, signal?: AbortSignal): Promise<{ items: AppealSummary[]; total: number }> {
  const query = new URLSearchParams({ limit: String(limit) });
  if (status) query.set("status", status);
  let response: Response;
  try {
    response = await apiFetch(`${API_BASE}/appeals?${query.toString()}`, {
      headers: { Accept: "application/json" },
      signal: requestSignal(undefined, signal),
    });
  } catch (cause) {
    if (cause instanceof ApiError || isAbortError(cause)) throw cause;
    throw new ApiError(0, cause instanceof Error ? cause.message : "Network error", { code: "NETWORK" });
  }
  if (!response.ok) throw await toApiError(response);
  const items = (await response.json()) as AppealSummary[];
  const total = Number(response.headers.get("X-Total-Count"));
  return { items, total: Number.isFinite(total) && total >= items.length ? total : items.length };
}

export function fetchAppeal(appealId: string, signal?: AbortSignal): Promise<AppealDetail> {
  return api<AppealDetail>(`/appeals/${appealId}`, { signal: requestSignal(undefined, signal) });
}

export function resolveAppeal(appealId: string, decision: "UPHELD" | "OVERTURNED", rationale: string, idempotencyKey: string) {
  return api(`/appeals/${appealId}/resolve`, {
    method: "POST",
    body: JSON.stringify({ decision, rationale, idempotency_key: idempotencyKey }),
    signal: requestSignal(),
  });
}

export function fetchStudentIncidents(sessionId: string, signal?: AbortSignal): Promise<StudentIncident[]> {
  return api<StudentIncident[]>(`/me/sessions/${sessionId}/incidents`, { signal: requestSignal(undefined, signal) });
}

export function submitAppeal(incidentId: string, rationale: string): Promise<StudentIncident> {
  return api<StudentIncident>(`/incidents/${incidentId}/appeal`, {
    method: "POST",
    body: JSON.stringify({ rationale }),
    signal: requestSignal(),
  });
}
