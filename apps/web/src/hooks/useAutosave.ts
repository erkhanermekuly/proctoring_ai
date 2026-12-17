import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "../api";
import { setAnswerValueLimit } from "../exam/offlineAnswers";
import { isAnswered } from "../lib/answers";
import {
  clearLocalAnswers,
  pendingAnswers,
  rememberVersions,
  resolveAnswerConflict,
  saveAnswer,
  syncAnswers,
  type AnswerConflict,
} from "../lib/examCore";
import {
  QUEUED,
  applySyncResult,
  fromRecords,
  markRetrying,
  markSyncing,
  mergeRestored,
  summarize,
  type AnswerError,
  type AnswerState,
  type Answers,
  type FlushResult,
  type SyncState,
} from "../lib/autosaveState";
import { timeoutSignal } from "../lib/time";
import type { AnswerRecord, SessionDetail } from "../lib/types";

export interface AutosaveApi {
  answers: Record<string, AnswerState>;
  setAnswer: (questionId: string, value: unknown) => void;
  /** Waits for the running pass, then syncs until the queue is empty (or fails). */
  flush: () => Promise<FlushResult>;
  resolve: (conflict: AnswerConflict, choice: "server" | "mine") => Promise<void>;
  applyServerVersions: (versions: Record<string, number>) => void;
  /** Drops this session's local records (after a successful submit). */
  clearLocal: () => Promise<void>;
  pendingCount: number;
  conflicts: AnswerConflict[];
  rejected: Array<{ questionId: string; error: AnswerError }>;
  /** Local (IndexedDB) answers of a previous visit are still being merged in. */
  restoring: boolean;
}

export { isAnswered };
export type { AnswerError, AnswerState, FlushResult, SyncState };

export interface AutosaveOptions {
  /** Answer size limit reported by the server (`exam.limits.answer_value_max_bytes`). */
  valueMaxBytes?: number;
}

interface PassOutcome {
  network: boolean;
  remaining: number;
}

const DEBOUNCE_MS = 800;
const RETRY_MS = 5_000;
const MAX_FLUSH_PASSES = 4;
const MAX_QUICK_RERUNS = 5;
/**
 * Local-first autosave: every change is persisted to IndexedDB immediately, then pushed to
 * the server after a short debounce. A pass never loses an edit made while it is running
 * (the queue re-bases it and another pass follows); `flush()` waits for the running pass and
 * drains the queue. Conflicts and server rejections are surfaced to the caller.
 */
export function useAutosave(sessionId: string, initial: AnswerRecord[], options: AutosaveOptions = {}): AutosaveApi {
  const { valueMaxBytes } = options;
  const [answers, setAnswers] = useState<Answers>(() => fromRecords(initial));
  const [restoring, setRestoring] = useState(true);
  const answersRef = useRef<Answers>(answers);
  const versions = useRef<Record<string, number>>(Object.fromEntries(initial.map((record) => [record.question_id, record.version])));
  const mounted = useRef(true);
  const inFlight = useRef<Promise<PassOutcome> | null>(null);
  const rerun = useRef(false);
  const quickReruns = useRef(0);
  const writes = useRef(new Set<Promise<unknown>>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const runSyncRef = useRef<() => Promise<PassOutcome>>(() => Promise.resolve({ network: false, remaining: 0 }));

  // The ref is the source of truth (no side effects inside setState updaters).
  const update = useCallback((change: (current: Answers) => Answers) => {
    const next = change(answersRef.current);
    if (next === answersRef.current) return;
    answersRef.current = next;
    if (mounted.current) setAnswers(next);
  }, []);

  const schedule = useCallback((delayMs: number, retry = false) => {
    const ref = retry ? retryTimer : timer;
    if (ref.current !== undefined) clearTimeout(ref.current);
    ref.current = setTimeout(() => {
      ref.current = undefined;
      if (mounted.current) void runSyncRef.current();
    }, delayMs);
  }, []);

  const runPass = useCallback(async (): Promise<PassOutcome> => {
    update(markSyncing);
    try {
      await Promise.allSettled([...writes.current]);
      const result = await syncAnswers(sessionId);
      for (const confirmed of result.confirmed) {
        versions.current[confirmed.question_id] = Math.max(versions.current[confirmed.question_id] ?? 0, confirmed.version);
      }
      update((current) => applySyncResult(current, result));
      return { network: false, remaining: result.remaining };
    } catch {
      update(markRetrying);
      if (mounted.current) schedule(RETRY_MS, true);
      return { network: true, remaining: summarize(answersRef.current, true).pending };
    }
  }, [sessionId, update, schedule]);

  const runSync = useCallback((): Promise<PassOutcome> => {
    if (inFlight.current) {
      rerun.current = true;
      return inFlight.current;
    }
    const task = runPass().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = task;
    void task.then((outcome) => {
      if (!mounted.current) return;
      const again = rerun.current || (!outcome.network && outcome.remaining > 0);
      rerun.current = false;
      if (!again) {
        quickReruns.current = 0;
        return;
      }
      quickReruns.current += 1;
      schedule(quickReruns.current > MAX_QUICK_RERUNS ? RETRY_MS : 0);
    });
    return task;
  }, [runPass, schedule]);
  runSyncRef.current = runSync;

  const stopTimers = useCallback(() => {
    for (const ref of [timer, retryTimer]) {
      if (ref.current !== undefined) clearTimeout(ref.current);
      ref.current = undefined;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopTimers();
    };
  }, [stopTimers]);

  // The local queue rejects oversized answers by the server's limit, not a constant in code.
  useEffect(() => {
    setAnswerValueLimit(sessionId, valueMaxBytes);
  }, [sessionId, valueMaxBytes]);

  // Resume (B11a): answers still queued in IndexedDB from a previous visit win over the
  // server snapshot in the UI and are sent right away.
  useEffect(() => {
    let cancelled = false;
    pendingAnswers(sessionId)
      .then((records) => {
        if (cancelled) return;
        update((current) => mergeRestored(current, records));
      })
      .catch(() => undefined)
      .finally(() => {
        if (cancelled) return;
        setRestoring(false);
        void runSyncRef.current();
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, update]);

  const setAnswer = useCallback(
    (questionId: string, value: unknown) => {
      const current = answersRef.current[questionId];
      const base = Math.max(current?.version ?? 0, versions.current[questionId] ?? 0);
      update((answersNow) => ({
        ...answersNow,
        [questionId]:
          current?.sync === "conflict" && current.conflict
            ? { ...current, value }
            : { value, version: base, sync: "local" },
      }));
      const stillCurrent = () => answersRef.current[questionId]?.value === value;
      const write = saveAnswer(sessionId, questionId, value, base)
        .then((record) => {
          if (!stillCurrent()) return;
          if (record.error) {
            update((answersNow) => ({
              ...answersNow,
              [questionId]: { value, version: base, sync: "rejected", error: { code: record.error ?? "", reason: record.errorReason } },
            }));
          } else if (mounted.current) {
            schedule(DEBOUNCE_MS);
          }
        })
        .catch(() => {
          if (!stillCurrent()) return;
          update((answersNow) => ({
            ...answersNow,
            [questionId]: { value, version: base, sync: "rejected", error: { code: "LOCAL_STORAGE" } },
          }));
        });
      writes.current.add(write);
      void write.finally(() => writes.current.delete(write));
    },
    [sessionId, update, schedule],
  );

  const flush = useCallback(async (): Promise<FlushResult> => {
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
    let outcome: PassOutcome = { network: false, remaining: 0 };
    for (let pass = 0; pass < MAX_FLUSH_PASSES; pass += 1) {
      if (inFlight.current) await inFlight.current;
      outcome = await runSync();
      if (outcome.network) break;
      if (outcome.remaining === 0 && summarize(answersRef.current, false).pending === 0) break;
    }
    return summarize(answersRef.current, outcome.network);
  }, [runSync]);

  const resolve = useCallback(
    async (conflict: AnswerConflict, choice: "server" | "mine") => {
      await resolveAnswerConflict(sessionId, conflict, choice);
      const questionId = conflict.questionId;
      versions.current[questionId] = Math.max(versions.current[questionId] ?? 0, conflict.serverVersion);
      if (choice === "server") {
        // The 409 body carries only the version; fetch the server's value explicitly.
        const detail = await api<SessionDetail>(`/sessions/${sessionId}`, { signal: timeoutSignal() });
        const record = detail.answers.find((item) => item.question_id === questionId);
        update((current) => ({
          ...current,
          [questionId]: { value: record?.value ?? null, version: record?.version ?? conflict.serverVersion, sync: "synced" },
        }));
        return;
      }
      update((current) => ({
        ...current,
        [questionId]: { value: current[questionId]?.value, version: conflict.serverVersion, sync: "local" },
      }));
      schedule(0);
    },
    [sessionId, update, schedule],
  );

  const applyServerVersions = useCallback(
    (serverVersions: Record<string, number>) => {
      void rememberVersions(sessionId, serverVersions).catch(() => undefined);
      const stale: string[] = [];
      for (const [questionId, version] of Object.entries(serverVersions)) {
        versions.current[questionId] = Math.max(versions.current[questionId] ?? 0, version);
        const state = answersRef.current[questionId];
        if (state?.sync === "synced" && version > state.version) stale.push(questionId);
      }
      schedule(0);
      if (stale.length === 0) return;
      // Another device advanced some answers: show the server's values, not stale ones.
      void api<SessionDetail>(`/sessions/${sessionId}`, { signal: timeoutSignal() })
        .then((detail) => {
          update((current) => {
            const next = { ...current };
            for (const record of detail.answers) {
              if (stale.includes(record.question_id) && next[record.question_id]?.sync === "synced") {
                next[record.question_id] = { value: record.value, version: record.version, sync: "synced" };
              }
            }
            return next;
          });
        })
        .catch(() => undefined);
    },
    [sessionId, update, schedule],
  );

  const clearLocal = useCallback(() => clearLocalAnswers(sessionId), [sessionId]);

  const pendingCount = useMemo(() => Object.values(answers).filter((state) => QUEUED.has(state.sync)).length, [answers]);
  const conflicts = useMemo(
    () => Object.values(answers).flatMap((state) => (state.sync === "conflict" && state.conflict ? [state.conflict] : [])),
    [answers],
  );
  const rejected = useMemo(
    () =>
      Object.entries(answers).flatMap(([questionId, state]) =>
        state.sync === "rejected" && state.error ? [{ questionId, error: state.error }] : [],
      ),
    [answers],
  );

  return { answers, setAnswer, flush, resolve, applyServerVersions, clearLocal, pendingCount, conflicts, rejected, restoring };
}
