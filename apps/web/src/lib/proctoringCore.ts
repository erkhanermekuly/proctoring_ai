/**
 * Thin adapter over `src/proctoring/*`. Hooks and the controller import from here; the
 * exam delivery hooks use `installReconnectSync`, `reconcileEvents` and `startHeartbeat`.
 */
import { API_BASE, apiFetch } from "../api";
import {
  clearSessionEvents,
  enqueueEvent,
  fetchSyncState,
  hasPendingEvents,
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

export type {
  AudioMonitorHandle,
  ClientEvent,
  EvidenceUploadJob,
  EvidenceRecorderHandle,
  QueuedEvent,
  ReconcileResult,
  SyncStateResponse,
};
export {
  BROWSER_DETECTOR_EVENTS,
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
  "SCREEN_SHARE_STOP",
]);

export function queueEvent(sessionId: string, event: ClientEvent): Promise<QueuedEvent> {
  return enqueueEvent(sessionId, event);
}

export function flushEvents(sessionId: string): Promise<number> {
  return syncEventOutbox(sessionId, API_BASE, apiFetch);
}

export function reconcileEvents(sessionId: string): Promise<ReconcileResult> {
  return reconcileAfterReconnect(sessionId, API_BASE, apiFetch);
}

/** B11b: при старте и возобновлении — часы, выравнивание нумерации, очистка подтверждённых. */
export function loadSyncState(sessionId: string): Promise<SyncStateResponse> {
  return fetchSyncState(sessionId, API_BASE, apiFetch);
}

export { clearSessionEvents, hasPendingEvents };
