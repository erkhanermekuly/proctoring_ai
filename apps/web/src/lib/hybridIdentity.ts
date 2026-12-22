/**
 * Серверная проверка личности до допуска (HYBRID_IDENTITY, ADR-013, HYB-04). Одна проба лица
 * уходит на сервер только по нажатию студента и только с одноразовым challenge. Допуск решает
 * сервер; клиент получает итог без сходства и порога. Если проверка невозможна, сервер отказывает
 * уже при запросе challenge — камера не включается, личность подтверждает сотрудник.
 */
import { API_BASE, ApiError, api, apiFetch, toApiError } from "../api";
import { requestSignal } from "../proctoring/net";
import { sha256Hex } from "./sha256";
import { delay } from "./time";

export interface HybridChallenge {
  challenge: string;
  expires_at: string;
  attempts_left: number;
}

export interface HybridVerdict {
  outcome: "VERIFIED" | "RETRY" | "MANUAL_REVIEW" | "UNAVAILABLE";
  attempts_left: number;
  receipt_id: string | null;
  status: string;
}

const PROBE_TIMEOUT_MS = 60_000;
const REPEATS = 4;
const REPEAT_MS = 2_000;

const path = (sessionId: string) => `/sessions/${sessionId}/identity-hybrid`;

export function requestHybridChallenge(sessionId: string): Promise<HybridChallenge> {
  return api<HybridChallenge>(`${path(sessionId)}/challenge`, { method: "POST", signal: requestSignal() });
}

/** Сервер не проверяет лицо сам (нет модели, эталона или попыток): решает сотрудник. */
export function needsStaff(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "IDENTITY_SERVER_CHECK_UNAVAILABLE" || error.code === "IDENTITY_ATTEMPTS_EXHAUSTED");
}

/** Challenge истёк или погашен: нужен новый, прежний снимок не переиспользуется. */
export function challengeStale(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "IDENTITY_CHALLENGE_EXPIRED" || error.code === "IDENTITY_CHALLENGE_INVALID");
}

/** Допуск получен слишком давно: сервер вернул попытку на проверку личности. */
export function admissionExpired(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.code !== "IDENTITY_CHECK_REQUIRED") return false;
  return (error.detail as { reason?: unknown } | undefined)?.reason === "ADMISSION_EXPIRED";
}

function repeatable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true; // обрыв сети: итог неизвестен
  return error.isNetwork || error.status >= 500 || error.code === "IDENTITY_VERIFICATION_IN_PROGRESS";
}

/**
 * Отправляет пробу. Обрыв связи и «проверка ещё идёт» повторяются с тем же challenge: сервер
 * отвечает уже принятым решением и вторую проверку не запускает. После отмены (`signal`: шаг
 * закрыт, личность подтвердил сотрудник) повторов нет.
 */
export async function submitHybridProbe(
  sessionId: string,
  challenge: string,
  probe: Blob,
  signal: AbortSignal,
  repeatMs = REPEAT_MS,
): Promise<HybridVerdict> {
  const digest = await sha256Hex(probe);
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const response = await apiFetch(`${API_BASE}${path(sessionId)}/verify`, {
        method: "POST",
        headers: { "Content-Type": "image/jpeg", "X-Content-Sha256": digest, "X-Identity-Challenge": challenge },
        body: probe,
        signal: requestSignal(PROBE_TIMEOUT_MS, signal),
      });
      if (!response.ok) throw await toApiError(response);
      return (await response.json()) as HybridVerdict;
    } catch (cause) {
      if (signal.aborted || attempt >= REPEATS || !repeatable(cause)) throw cause;
      await delay(repeatMs, signal);
    }
  }
}
