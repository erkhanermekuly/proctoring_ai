/**
 * Thin adapter over `src/proctoring/*`. Hooks and the controller import from here; the
 * exam delivery hooks use `installReconnectSync`, `reconcileEvents` and `startHeartbeat`.
 */
import { API_BASE, apiFetch } from "../api";
import {
  clearSessionEvents,
  enqueueEvent,
  fetchSyncState,
  hasPendingEvents as hasPendingServerEvents,
  installReconnectSync,
  reconcileAfterReconnect,
  syncEventOutbox,
  type QueuedEvent,
  type ReconcileResult,
  type SyncStateResponse,
} from "../proctoring/eventOutbox";
import {
  BROWSER_DETECTOR_EVENTS,
  monitorBrowserEvents,
  monitorMediaTrack,
  monitorScreenShare,
  startHeartbeat,
  type ClientEvent,
} from "../proctoring/events";
import {
  EncryptedEvidenceRingBuffer,
  selectRecorderMimeType,
  startEvidenceRecorder,
  type EvidenceRecorderHandle,
} from "../proctoring/evidenceBuffer";
import { EvidenceUploadQueue, type EvidenceUploadJob } from "../proctoring/evidenceUpload";
import { startAudioMonitor, type AudioMonitorHandle } from "../proctoring/audioMonitor";
import {
  LocalPolicyLostError,
  clearLocalSession,
  enqueueLocalEvent,
  fetchLocalSyncState,
  hasPendingLocalEvents,
  syncLocalOutbox,
  type PendingLocalEvent,
} from "../proctoring/localEventOutbox";
import {
  attemptPolicy,
  confirmAttemptPolicy,
  forgetAttemptPolicy,
  isLocalAttempt,
  isLocalProfile,
  isServerAssisted,
  serverMediaAllowed,
} from "../proctoring/sessionPolicy";

export type {
  AudioMonitorHandle,
  ClientEvent,
  PendingLocalEvent,
  EvidenceUploadJob,
  EvidenceRecorderHandle,
  QueuedEvent,
  ReconcileResult,
  SyncStateResponse,
};
export {
  BROWSER_DETECTOR_EVENTS,
  LocalPolicyLostError,
  EncryptedEvidenceRingBuffer,
  startAudioMonitor,
  EvidenceUploadQueue,
  installReconnectSync,
  monitorBrowserEvents,
  monitorMediaTrack,
  monitorScreenShare,
  selectRecorderMimeType,
  startEvidenceRecorder,
  startHeartbeat,
};

/** Event types for which a pre/post evidence clip is extracted. */
export const EVIDENCE_TRIGGERS: ReadonlySet<string> = new Set([
  "FACE_MISSING",
  "MULTIPLE_FACES",
  "IDENTITY_MISMATCH",
  "PHONE_DETECTED",
  "BOOK_PAPER_DETECTED",
  "MULTIPLE_SPEAKERS",
  "SCREEN_SHARE_STOP",
]);

/**
 * Канал событий выбирается по замороженной политике попытки (proctoring/sessionPolicy.ts):
 * SERVER_ASSISTED — прежняя очередь с пакетами, LOCAL_ONLY — закрытая схема по одному событию.
 * Пока политика неизвестна, события не ставятся в очередь и не отправляются; на origin
 * LOCAL_ONLY прежняя очередь не отправляется вовсе (в ней могли остаться события старой сборки).
 */
export function queueEvent(sessionId: string, event: ClientEvent): Promise<QueuedEvent> {
  if (!isServerAssisted(sessionId)) return Promise.reject(new Error("Server-assisted events are disabled for this attempt"));
  return enqueueEvent(sessionId, event);
}

/** Событие попытки LOCAL_ONLY: в очередь попадают только тип, время и длительность. */
export function queueLocalEvent(sessionId: string, event: ClientEvent): Promise<PendingLocalEvent> {
  if (!isLocalAttempt(sessionId)) return Promise.reject(new Error("Local events are disabled for this attempt"));
  return enqueueLocalEvent(sessionId, event);
}

function policyLost(sessionId: string, cause: unknown): never {
  if (cause instanceof LocalPolicyLostError) forgetAttemptPolicy(sessionId);
  throw cause;
}

export function flushEvents(sessionId: string): Promise<number> {
  if (isLocalAttempt(sessionId)) return syncLocalOutbox(sessionId, API_BASE, apiFetch).catch((cause) => policyLost(sessionId, cause));
  // Политика не запомнена (вкладку перезагрузили после сдачи): прежняя очередь дошлётся
  // только на origin с серверной обработкой.
  if (!serverMediaAllowed() || isLocalProfile(attemptPolicy(sessionId)?.profile)) return Promise.resolve(0);
  return syncEventOutbox(sessionId, API_BASE, apiFetch);
}

async function reconcileLocal(sessionId: string): Promise<ReconcileResult> {
  const state = await fetchLocalSyncState(sessionId, API_BASE, apiFetch).catch((cause) => policyLost(sessionId, cause));
  if (!confirmAttemptPolicy(sessionId, state)) throw new LocalPolicyLostError("POLICY_CONFLICT");
  let lastSequence = state.last_confirmed_event_sequence ?? 0;
  try {
    lastSequence = Math.max(lastSequence, await syncLocalOutbox(sessionId, API_BASE, apiFetch));
  } catch (cause) {
    // 429/5xx/сеть: события остаются в очереди, состояние сервера всё равно возвращается.
    if (cause instanceof LocalPolicyLostError) policyLost(sessionId, cause);
  }
  return {
    lastSequence,
    serverDeadline: state.server_deadline ?? null,
    serverTime: state.server_time ?? null,
    status: state.status ?? null,
    answerVersions: state.answer_versions ?? {},
  };
}

export function reconcileEvents(sessionId: string): Promise<ReconcileResult> {
  if (isLocalAttempt(sessionId)) return reconcileLocal(sessionId);
  if (!isServerAssisted(sessionId)) return Promise.reject(new Error("The attempt policy is unknown"));
  return reconcileAfterReconnect(sessionId, API_BASE, apiFetch);
}

/** B11b: при старте и возобновлении — часы, выравнивание нумерации, очистка подтверждённых. */
export async function loadSyncState(sessionId: string): Promise<SyncStateResponse> {
  if (isLocalAttempt(sessionId)) {
    const state = await fetchLocalSyncState(sessionId, API_BASE, apiFetch).catch((cause) => policyLost(sessionId, cause));
    if (!confirmAttemptPolicy(sessionId, state)) throw new LocalPolicyLostError("POLICY_CONFLICT");
    return state;
  }
  if (!isServerAssisted(sessionId)) throw new Error("The attempt policy is unknown");
  return fetchSyncState(sessionId, API_BASE, apiFetch);
}

export async function hasPendingEvents(sessionId: string): Promise<boolean> {
  if (isLocalAttempt(sessionId)) return hasPendingLocalEvents(sessionId);
  return hasPendingServerEvents(sessionId);
}

export { clearLocalSession, clearSessionEvents };
