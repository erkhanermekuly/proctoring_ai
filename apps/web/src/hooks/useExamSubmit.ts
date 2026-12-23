import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "../api";
import { resendBeforeSubmit } from "../lib/autosaveState";
import { delay } from "../lib/time";
import type { Session } from "../lib/types";
import type { FlushResult } from "./useAutosave";

/** confirm → saving → (submitting | unsynced → submitting) → idle; failed allows a retry. */
export type SubmitPhase = "idle" | "confirm" | "saving" | "unsynced" | "submitting" | "failed";
/** Deadline auto-submit: running, waiting for the network, done or failed (worker closes). */
export type AutoSubmitState = "idle" | "running" | "waiting" | "done" | "failed";

export interface SubmitDeps {
  flushAnswers: () => Promise<FlushResult>;
  /** Proctoring: send queued events and settle clips (best effort, never throws). */
  flushProctoring: () => Promise<void>;
  submit: () => Promise<Session>;
  reload: () => Promise<void>;
  clearLocal: () => Promise<void>;
  /** Local epoch ms until which the server still accepts a late submit (deadline + grace). */
  graceEndsAt: () => number;
  /**
   * Asks the server for the current deadline before an automatic submit and returns the
   * remaining ms (null — unknown). Under the PAUSE policy the server extends the deadline by
   * the time spent offline, so a deadline that expired offline may be in the future again.
   */
  refreshRemaining?: () => Promise<number | null>;
  /** PAUSE policy: the attempt's time stops while offline, so waiting for the network never expires. */
  timePausedOffline?: () => boolean;
}

export interface ExamSubmitApi {
  phase: SubmitPhase;
  auto: AutoSubmitState;
  lastFlush: FlushResult | null;
  error: unknown;
  open: () => void;
  cancel: () => void;
  confirm: () => void;
  submitAnyway: () => void;
  autoSubmit: () => void;
}

const PROCTORING_FLUSH_MS = 15_000;
const AUTO_RETRY_MS = 3_000;

function settleWithin(task: Promise<unknown>, ms: number): Promise<void> {
  return Promise.race([task.then(() => undefined, () => undefined), delay(ms)]);
}

function waitForOnline(until: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || navigator.onLine) {
      resolve(true);
      return;
    }
    const finish = (online: boolean) => {
      window.removeEventListener("online", onOnline);
      signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      resolve(online);
    };
    const onOnline = () => finish(true);
    const onAbort = () => finish(false);
    // Infinity (PAUSE policy): wait for the network without a time limit.
    const timer = Number.isFinite(until) ? setTimeout(() => finish(false), Math.max(0, until - Date.now())) : undefined;
    window.addEventListener("online", onOnline);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Submission of the attempt: explicit (dialog) and automatic at the server deadline. */
export function useExamSubmit(deps: SubmitDeps): ExamSubmitApi {
  const [phase, setPhase] = useState<SubmitPhase>("idle");
  const [auto, setAuto] = useState<AutoSubmitState>("idle");
  const [lastFlush, setLastFlush] = useState<FlushResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const run = useRef(0);
  const mounted = useRef(true);
  const autoController = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      run.current += 1;
      autoController.current?.abort();
    };
  }, []);

  const finish = useCallback(async () => {
    await depsRef.current.clearLocal().catch(() => undefined);
  }, []);

  const doSubmit = useCallback(
    async (token: number) => {
      setPhase("submitting");
      setError(null);
      try {
        await depsRef.current.submit();
        await finish();
        if (mounted.current && run.current === token) setPhase("idle");
      } catch (cause) {
        if (!mounted.current || run.current !== token) return;
        if (cause instanceof ApiError && cause.status === 409) {
          // Already closed (worker/proctor): show the stored result.
          await depsRef.current.reload();
          if (mounted.current) setPhase("idle");
          return;
        }
        setError(cause);
        setPhase("failed");
      }
    },
    [finish],
  );

  const save = useCallback(async () => {
    const token = ++run.current;
    setPhase("saving");
    setError(null);
    const [result] = await Promise.all([
      depsRef.current.flushAnswers(),
      settleWithin(depsRef.current.flushProctoring(), PROCTORING_FLUSH_MS),
    ]);
    if (!mounted.current || run.current !== token) return; // cancelled meanwhile
    setLastFlush(result);
    if (result.ok) await doSubmit(token);
    else setPhase("unsynced");
  }, [doSubmit]);

  const open = useCallback(() => {
    setError(null);
    setPhase((current) => (current === "idle" || current === "failed" ? "confirm" : current));
  }, []);

  const cancel = useCallback(() => {
    run.current += 1;
    setPhase((current) => (current === "submitting" ? current : "idle"));
  }, []);

  const confirm = useCallback(() => void save(), [save]);
  const submitAnyway = useCallback(() => void doSubmit(++run.current), [doSubmit]);

  const autoSubmit = useCallback(() => {
    if (autoController.current) return;
    const controller = new AbortController();
    autoController.current = controller;
    run.current += 1; // the deadline replaces any open dialog
    setPhase("idle");
    const { signal } = controller;
    void (async () => {
      setAuto("running");
      const waitUntil = () => (depsRef.current.timePausedOffline?.() ? Number.POSITIVE_INFINITY : depsRef.current.graceEndsAt());
      while (!signal.aborted) {
        const until = waitUntil();
        if (!(await waitForOnline(until, signal))) break;
        if (signal.aborted) return;
        const remaining = await depsRef.current.refreshRemaining?.().catch(() => null);
        if (signal.aborted) return;
        if (typeof remaining === "number" && remaining > 0) {
          // Time was paused while offline: the attempt continues until the new deadline.
          autoController.current = null;
          setAuto("idle");
          return;
        }
        setAuto("running");
        const [flushed] = await Promise.all([
          depsRef.current.flushAnswers().catch(() => null),
          settleWithin(depsRef.current.flushProctoring(), PROCTORING_FLUSH_MS),
        ]);
        if (signal.aborted) return;
        if (resendBeforeSubmit(flushed, depsRef.current.graceEndsAt(), AUTO_RETRY_MS)) {
          setAuto("waiting");
          await delay(AUTO_RETRY_MS, signal).catch(() => undefined);
          continue;
        }
        try {
          await depsRef.current.submit();
          await finish();
          if (!signal.aborted) setAuto("done");
          return;
        } catch (cause) {
          if (signal.aborted) return;
          if (cause instanceof ApiError && cause.status === 409) {
            await depsRef.current.reload();
            if (!signal.aborted) setAuto("done");
            return;
          }
          if (!(cause instanceof ApiError && (cause.isNetwork || cause.status >= 500 || cause.status === 429))) break;
        }
        if (Date.now() >= waitUntil()) break;
        setAuto("waiting");
        await delay(AUTO_RETRY_MS, signal).catch(() => undefined);
      }
      if (signal.aborted) return;
      // The server closes the attempt itself after the grace period with the saved answers.
      setAuto("failed");
      await depsRef.current.reload().catch(() => undefined);
    })();
  }, [finish]);

  return { phase, auto, lastFlush, error, open, cancel, confirm, submitAnyway, autoSubmit };
}
