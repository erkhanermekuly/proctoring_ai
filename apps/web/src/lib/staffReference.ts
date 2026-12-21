/**
 * Очная регистрация эталона лица сотрудником (ADR-013, HYB-03). Снимок уходит на сервер один
 * раз; там остаётся только зашифрованный шаблон, само фото не хранится и обратно не выдаётся.
 */
import { API_BASE, api, apiFetch, toApiError } from "../api";
import { requestSignal } from "../proctoring/net";

export interface StaffReferenceStatus {
  /** Есть эталон с подтверждённым источником: регистрировать не нужно. */
  approved: boolean;
  registered_at: string | null;
  consent_version: string;
}

const path = (sessionId: string) => `/sessions/${sessionId}/identity-hybrid/reference`;

export function loadStaffReference(sessionId: string, signal?: AbortSignal): Promise<StaffReferenceStatus> {
  return api<StaffReferenceStatus>(path(sessionId), { signal: requestSignal(undefined, signal) });
}

/** Вызывается только после отметок о сверке документа и согласии студента. */
export async function registerStaffReference(
  sessionId: string,
  snapshot: { blob: Blob; digest: string },
  consentVersion: string,
): Promise<StaffReferenceStatus> {
  const response = await apiFetch(`${API_BASE}${path(sessionId)}`, {
    method: "PUT",
    headers: {
      "Content-Type": "image/jpeg",
      "X-Content-Sha256": snapshot.digest,
      "X-Document-Checked": "true",
      "X-Face-Consent": consentVersion,
    },
    body: snapshot.blob,
    signal: requestSignal(60_000),
  });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as StaffReferenceStatus;
}
