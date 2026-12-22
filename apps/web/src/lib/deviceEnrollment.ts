/**
 * Регистрация устройства и локальное подтверждение личности (план, P0-04). На сервер уходят
 * только открытый ключ устройства, подпись вызова и одноразовый код, который студент называет
 * сотруднику очно. Изображение лица, шаблон и величина сходства остаются на устройстве.
 */
import { api } from "../api";
import { IDENTITY_MODEL_VERSION } from "../proctoring/identity/identityModel";
import { bindEnrollment, deviceFingerprint, devicePublicKey, signChallenge, templateStatus, type TemplateStatus } from "../proctoring/identity/templateStore";
import { requestSignal } from "../proctoring/net";
import type { LifecycleResponse } from "./types";

export interface DeviceEnrollmentRow {
  id: string;
  status: "PENDING" | "CONFIRMED" | "REVOKED" | string;
  key_fingerprint: string;
  model_version: string;
  created_at: string;
  confirmed_at: string | null;
  expires_at: string | null;
}

export interface DeviceEnrollmentCreated extends DeviceEnrollmentRow {
  /** Одноразовый код: показывается студенту один раз, сервер хранит только его хэш. */
  code: string;
  code_expires_at: string;
}

export interface DeviceEnrollmentList {
  items: DeviceEnrollmentRow[];
  ttl_days: number;
  local_only: boolean;
}

interface LocalChallenge {
  challenge: string;
  expires_in: number;
  enrollments: DeviceEnrollmentRow[];
}

/**
 * Состояние этого устройства: NONE — не зарегистрировано; PENDING — ждёт очного подтверждения
 * сотрудником; READY — подтверждено и шаблон на месте; STALE — регистрация есть, но шаблона
 * на устройстве нет (очищено хранилище, истёк срок) — устройство регистрируется заново.
 */
export type DeviceState =
  | { kind: "NONE" }
  | { kind: "PENDING"; enrollment: DeviceEnrollmentRow }
  | { kind: "READY"; enrollment: DeviceEnrollmentRow }
  | { kind: "STALE"; enrollment: DeviceEnrollmentRow };

export function deviceState(
  items: readonly DeviceEnrollmentRow[],
  fingerprint: string,
  template: TemplateStatus | null,
  now = Date.now(),
): DeviceState {
  const mine = items.filter((row) => row.key_fingerprint === fingerprint);
  const live = (row: DeviceEnrollmentRow) => row.expires_at !== null && Date.parse(row.expires_at) > now;
  const confirmed = mine.find((row) => row.status === "CONFIRMED" && live(row));
  const pending = mine.find((row) => row.status === "PENDING");
  const enrollment = confirmed ?? pending;
  if (!enrollment) return { kind: "NONE" };
  const bound = template !== null && template.enrollmentId === enrollment.id && template.expiresAt > now;
  if (!bound) return { kind: "STALE", enrollment };
  return enrollment === confirmed ? { kind: "READY", enrollment } : { kind: "PENDING", enrollment };
}

export function listDeviceEnrollments(signal?: AbortSignal): Promise<DeviceEnrollmentList> {
  return api<DeviceEnrollmentList>("/account/device-enrollments", { signal: requestSignal(undefined, signal) });
}

/** Состояние этого устройства для владельца шаблона и срок действия регистраций на сервере. */
export async function loadDeviceState(owner: string, signal?: AbortSignal): Promise<{ state: DeviceState; ttlDays: number; localOnly: boolean }> {
  const [list, fingerprint, template] = await Promise.all([listDeviceEnrollments(signal), deviceFingerprint(), templateStatus(owner)]);
  const state = deviceState(list.items, fingerprint, template);
  // Сотрудник подтвердил регистрацию: срок локального шаблона не превышает срока на сервере.
  if (state.kind === "READY" && state.enrollment.expires_at) {
    await bindEnrollment(owner, state.enrollment.id, Date.parse(state.enrollment.expires_at));
  }
  return { state, ttlDays: list.ttl_days, localOnly: list.local_only };
}

/**
 * Отправляет серверу открытый ключ устройства после того, как шаблон сохранён локально, и
 * связывает шаблон с созданной регистрацией. Возвращает код для сотрудника.
 */
export async function registerDevice(owner: string): Promise<DeviceEnrollmentCreated> {
  const created = await api<DeviceEnrollmentCreated>("/account/device-enrollments", {
    method: "POST",
    body: JSON.stringify({ public_key: await devicePublicKey(), model_version: IDENTITY_MODEL_VERSION }),
    signal: requestSignal(),
  });
  await bindEnrollment(owner, created.id);
  return created;
}

export function forgetDeviceEnrollment(enrollmentId: string): Promise<void> {
  return api<void>(`/account/device-enrollments/${enrollmentId}`, { method: "DELETE", signal: requestSignal() });
}

/**
 * Сверка на устройстве прошла: устройство подписывает одноразовый вызов сервера своим
 * неизвлекаемым ключом. Сервер проверяет подпись и очно подтверждённую регистрацию.
 */
export async function confirmLocalIdentity(sessionId: string, enrollmentId: string): Promise<LifecycleResponse> {
  const issued = await api<LocalChallenge>(`/sessions/${sessionId}/identity-local/challenge`, { method: "POST", signal: requestSignal() });
  return api<LifecycleResponse>(`/sessions/${sessionId}/identity-local`, {
    method: "POST",
    body: JSON.stringify({ enrollment_id: enrollmentId, challenge: issued.challenge, signature: await signChallenge(issued.challenge) }),
    signal: requestSignal(),
  });
}

/** Сотрудник: код, который студент назвал очно, подтверждает регистрацию устройства. */
export function confirmDeviceCode(userId: string, code: string): Promise<DeviceEnrollmentRow> {
  return api<DeviceEnrollmentRow>(`/admin/users/${userId}/device-enrollments/confirm`, {
    method: "POST",
    body: JSON.stringify({ code }),
    signal: requestSignal(),
  });
}

/** Сотрудник: личность подтверждена очно по документу (утверждённая альтернатива). */
/**
 * Сотрудник подтвердил личность по документу. Маршрут — по замороженному профилю попытки:
 * у HYBRID_IDENTITY своя запись допуска (ADR-013), у LOCAL_ONLY — прежняя.
 */
export function confirmInPerson(sessionId: string, profile: string | null | undefined = "LOCAL_ONLY"): Promise<LifecycleResponse> {
  const route = profile === "HYBRID_IDENTITY" ? "identity-hybrid" : "identity-local";
  return api<LifecycleResponse>(`/sessions/${sessionId}/${route}/in-person`, {
    method: "POST",
    body: JSON.stringify({ document_checked: true }),
    signal: requestSignal(),
  });
}

/** HYBRID_IDENTITY во время экзамена: сотрудник повторно сверил документ. Допуск не меняется. */
export function recheckDocument(sessionId: string): Promise<{ rechecked_at: string }> {
  return api<{ rechecked_at: string }>(`/sessions/${sessionId}/identity-hybrid/recheck`, {
    method: "POST",
    body: JSON.stringify({ document_checked: true }),
    signal: requestSignal(),
  });
}
