/**
 * Pure state transitions of the autosave UI (used by `hooks/useAutosave`). Kept separate so
 * that the "never lose an edit made during a sync pass" rules are unit-tested.
 */
import type { AnswerConflict, AnswerSyncResult, PendingAnswer } from "./examCore";
import { stableStringify } from "./examCore";
import type { AnswerRecord } from "./types";

/** synced — confirmed by the server; local/syncing — queued; retrying — network failure;
 * conflict — ANSWER_VERSION_CONFLICT; rejected — the server refused the value (4xx). */
export type SyncState = "synced" | "local" | "syncing" | "retrying" | "conflict" | "rejected";

export interface AnswerError {
  code: string;
  reason?: string;
}

export interface AnswerState {
  value: unknown;
  version: number;
  sync: SyncState;
  conflict?: AnswerConflict;
  error?: AnswerError;
}

export type Answers = Record<string, AnswerState>;

export interface FlushResult {
  ok: boolean;
  /** Answers not yet confirmed by the server (queued or waiting for the network). */
  pending: number;
  conflicts: number;
  rejected: number;
  /** The last pass failed on the network (offline, timeout, 5xx). */
  network: boolean;
}

export const QUEUED: ReadonlySet<SyncState> = new Set(["local", "syncing", "retrying"]);

export function fromRecords(records: AnswerRecord[]): Answers {
  return Object.fromEntries(
    records.map((record) => [record.question_id, { value: record.value, version: record.version, sync: "synced" as SyncState }]),
  );
}

export function restoredState(record: PendingAnswer): AnswerState {
  if (record.conflict) {
    return {
      value: record.value,
      version: record.expectedVersion,
      sync: "conflict",
      conflict: { questionId: record.questionId, serverVersion: record.serverVersion ?? 0 },
    };
  }
  if (record.error) {
    return { value: record.value, version: record.expectedVersion, sync: "rejected", error: { code: record.error, reason: record.errorReason } };
  }
  return { value: record.value, version: record.expectedVersion, sync: "local" };
}

/** Resume: records still queued locally win over the server snapshot, unless already edited here. */
export function mergeRestored(answers: Answers, records: PendingAnswer[]): Answers {
  const next = { ...answers };
  for (const record of records) {
    const state = next[record.questionId];
    if (state && state.sync !== "synced") continue;
    next[record.questionId] = restoredState(record);
  }
  return next;
}

export function summarize(answers: Answers, network: boolean): FlushResult {
  const states = Object.values(answers);
  const pending = states.filter((state) => QUEUED.has(state.sync)).length;
  const conflicts = states.filter((state) => state.sync === "conflict").length;
  const rejected = states.filter((state) => state.sync === "rejected").length;
  return { ok: !network && pending === 0 && conflicts === 0 && rejected === 0, pending, conflicts, rejected, network };
}

/**
 * Автосдача: последние ответы не дошли из-за сети или сбоя сервера, а он их ещё принимает
 * (`graceEndsAt`) — сначала повторить отправку, иначе сдача закрепит прежний текст.
 */
export function resendBeforeSubmit(flushed: FlushResult | null, graceEndsAt: number, retryMs: number, now = Date.now()): boolean {
  return flushed !== null && flushed.network && flushed.pending > 0 && now + retryMs < graceEndsAt;
}

function mapSync(answers: Answers, from: ReadonlySet<SyncState>, to: SyncState): Answers {
  const next = { ...answers };
  for (const [id, state] of Object.entries(next)) if (from.has(state.sync)) next[id] = { ...state, sync: to };
  return next;
}

export const markSyncing = (answers: Answers) => mapSync(answers, new Set(["local", "retrying"]), "syncing");
export const markRetrying = (answers: Answers) => mapSync(answers, new Set(["syncing"]), "retrying");

/**
 * Applies one sync pass. A confirmation marks an answer synced only if the value on screen
 * is the confirmed one; an edit made while the request was in flight stays queued (B1).
 */
export function applySyncResult(answers: Answers, result: AnswerSyncResult): Answers {
  const next = { ...answers };
  for (const confirmed of result.confirmed) {
    const state = next[confirmed.question_id];
    const same = state !== undefined && stableStringify(state.value) === stableStringify(confirmed.value);
    next[confirmed.question_id] =
      state === undefined || (same && QUEUED.has(state.sync))
        ? { value: confirmed.value, version: confirmed.version, sync: "synced" }
        : { ...state, version: Math.max(state.version, confirmed.version) };
  }
  for (const conflict of result.conflicts) {
    const state = next[conflict.questionId];
    next[conflict.questionId] = { value: state?.value, version: state?.version ?? 0, sync: "conflict", conflict };
  }
  for (const rejected of result.rejected) {
    const state = next[rejected.questionId];
    next[rejected.questionId] = {
      value: state?.value,
      version: state?.version ?? 0,
      sync: "rejected",
      error: { code: rejected.code, reason: rejected.reason },
    };
  }
  return mapSync(next, new Set(["syncing"]), "local");
}
