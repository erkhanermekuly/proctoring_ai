/**
 * Thin adapter over `src/exam/*`. Everything the pages need from the offline-answer queue
 * and the system check goes through here, so the UI depends on the stable interface below
 * rather than on the exact core signatures (docs/api/contracts.md, "Клиентские модули").
 */
import { API_BASE, apiFetch } from "../api";
import {
  clearSessionAnswers,
  listPendingAnswers,
  rememberServerVersions,
  resolveConflict,
  saveAnswerLocally,
  stableStringify,
  syncPendingAnswers,
  type ConfirmedAnswer,
  type PendingAnswer,
  type RejectedAnswer,
} from "../exam/offlineAnswers";
import {
  runSystemCheck,
  type SystemCheckError,
  type SystemCheckResult,
} from "../exam/systemCheck";

export type { ConfirmedAnswer, PendingAnswer, RejectedAnswer, SystemCheckError, SystemCheckResult };
export { stableStringify };

export interface DevicePolicy {
  requiresCamera: boolean;
  requiresMicrophone: boolean;
  requiresScreenShare: boolean;
}

export interface AnswerConflict {
  questionId: string;
  /** `current_version` reported by the server (409 ANSWER_VERSION_CONFLICT). */
  serverVersion: number;
}

export interface AnswerSyncResult {
  confirmed: ConfirmedAnswer[];
  conflicts: AnswerConflict[];
  rejected: RejectedAnswer[];
  /** Records still waiting to be sent (edits made while the pass was running). */
  remaining: number;
}

/** Persists the answer in IndexedDB (one record per session+question). */
export function saveAnswer(
  sessionId: string,
  questionId: string,
  value: unknown,
  expectedVersion: number,
): Promise<PendingAnswer> {
  return saveAnswerLocally(sessionId, questionId, value, expectedVersion);
}

/** Pushes the local queue to `PATCH /sessions/{id}/answers`; conflicts do not block it. */
export async function syncAnswers(sessionId: string): Promise<AnswerSyncResult> {
  const result = await syncPendingAnswers(sessionId, API_BASE, apiFetch);
  return {
    confirmed: result.confirmed,
    conflicts: result.conflicts.map((conflict) => ({
      questionId: conflict.questionId,
      serverVersion: conflict.currentVersion,
    })),
    rejected: result.rejected,
    remaining: result.remaining,
  };
}

/** Local records of a session (resume after reload: merge them into the UI). */
export function pendingAnswers(sessionId: string): Promise<PendingAnswer[]> {
  return listPendingAnswers(sessionId);
}

/**
 * Resolves a version conflict: "server" drops the local record, "mine" re-bases
 * the local value on the server version so that the next sync overwrites it.
 */
export function resolveAnswerConflict(
  sessionId: string,
  conflict: AnswerConflict,
  choice: "server" | "mine",
): Promise<void> {
  return resolveConflict(sessionId, conflict.questionId, choice === "server", conflict.serverVersion);
}

export function rememberVersions(sessionId: string, versions: Record<string, number>): Promise<void> {
  return rememberServerVersions(sessionId, versions);
}

/** Removes the session's local answers after a successful submit (shared computers). */
export function clearLocalAnswers(sessionId: string): Promise<void> {
  return clearSessionAnswers(sessionId);
}

export function runDeviceCheck(policy: DevicePolicy): Promise<SystemCheckResult> {
  return runSystemCheck(policy, API_BASE, { fetcher: apiFetch });
}
