import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";

import { ApiError, api, isAbortError } from "../api";
import { installReconnectSync, reconcileEvents, startHeartbeat } from "../lib/proctoringCore";
import type { SocketMessage, SocketStatus } from "../lib/sessionSocket";
import {
  attemptPolicy,
  confirmAttemptPolicy,
  rememberAttemptPolicy,
  watchAttemptPolicy,
  type AttemptPolicy,
} from "../proctoring/sessionPolicy";
import { ServerClock, crossedThreshold, timeoutSignal } from "../lib/time";
import type { LifecycleResponse, Session, SessionDetail } from "../lib/types";
import { useOnline } from "./useOnline";
import type { SensorSnapshot } from "./useProctoring";
import { useSessionSocket } from "./useSessionSocket";
import { useReconnectEffect } from "./useReconnectEffect";

export const RUNNING_STATUSES = new Set(["IN_PROGRESS", "TEMP_OFFLINE"]);
export const FINISHED_STATUSES = new Set(["COMPLETED", "TERMINATED"]);
/** Server grace after `server_deadline` during which answers and submit are still accepted. */
export const SUBMISSION_GRACE_MS = 60_000;
/** Имя события окна с сообщениями WebSocket студента: `{ sessionId, message }`. */
export const SESSION_MESSAGE_EVENT = "proctoring:session-message";

const HEARTBEAT_MS = 10_000;
const HEARTBEAT_TIMEOUT_MS = 8_000;
const SUBMIT_TIMEOUT_MS = 30_000;
const QUESTION_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

function isAlive(lifetime: MutableRefObject<AbortController | null>): boolean {
  return lifetime.current !== null && !lifetime.current.signal.aborted;
}

export type LifecyclePatch = Partial<Omit<LifecycleResponse, "server_time">> & {
  server_time?: string | null;
};

export interface ReconcileSnapshot {
  versions: Record<string, number>;
  at: number;
}

export interface ExamSessionOptions {
  /** Latest device state from `useProctoring().sensors`, sent with every heartbeat. */
  sensorsRef?: MutableRefObject<SensorSnapshot | null>;
}

export interface ExamSessionApi {
  detail: SessionDetail | null;
  loading: boolean;
  error: unknown;
  status: string;
  serverDeadline: string | null;
  remainingMs: number;
  /** Last crossed warning threshold in ms (300000 / 60000 / 0), announced once. */
  warning: number | null;
  notices: string[];
  dismissNotice: (code: string) => void;
  socketStatus: SocketStatus;
  online: boolean;
  reconnected: boolean;
  /**
   * Замороженная политика обработки попытки; null — неизвестна или потеряна (ответ сервера
   * разошёлся с запомненным): устройства не открываются, интерфейс предлагает восстановление.
   */
  policy: AttemptPolicy | null;
  /** `answer_versions` from the latest sync-state after a reconnect. */
  lastReconcile: ReconcileSnapshot | null;
  reload: () => Promise<void>;
  /** Immediate heartbeat; resolves to the current server deadline (null on failure). */
  pulse: () => Promise<string | null>;
  applyLifecycle: (patch: LifecyclePatch) => void;
  submit: () => Promise<Session>;
  submitting: boolean;
  clock: ServerClock;
}

export function useExamSession(sessionId: string, options: ExamSessionOptions = {}): ExamSessionApi {
  const clock = useMemo(() => new ServerClock(), []);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [status, setStatus] = useState<string>("CREATED");
  const [serverDeadline, setServerDeadline] = useState<string | null>(null);
  const [remainingMs, setRemainingMs] = useState(Number.POSITIVE_INFINITY);
  const [warning, setWarning] = useState<number | null>(null);
  const [notices, setNotices] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [reconnected, setReconnected] = useState(false);
  const [lastReconcile, setLastReconcile] = useState<ReconcileSnapshot | null>(null);
  const [policy, setPolicy] = useState<AttemptPolicy | null>(() => attemptPolicy(sessionId));
  const online = useOnline();
  const lifetime = useRef<AbortController | null>(null);
  const deadlineFired = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryAttempt = useRef(0);
  const sensorsRef = options.sensorsRef;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => {
      controller.abort();
      if (retryTimer.current !== undefined) clearTimeout(retryTimer.current);
    };
  }, []);

  useEffect(() => {
    setPolicy(attemptPolicy(sessionId));
    return watchAttemptPolicy(sessionId, setPolicy);
  }, [sessionId]);

  const applyLifecycle = useCallback(
    (patch: LifecyclePatch) => {
      // Старт, heartbeat и восстановление возвращают замороженную политику: расхождение с
      // запомненной стирает её (потеря политики), а не переключает режим обработки.
      if (patch.processing_profile !== undefined && attemptPolicy(sessionId)) confirmAttemptPolicy(sessionId, patch);
      if (patch.server_time) clock.sync(patch.server_time);
      if (patch.status) setStatus(patch.status);
      if (patch.server_deadline !== undefined) setServerDeadline(patch.server_deadline);
    },
    [clock, sessionId],
  );

  const reload = useCallback(async () => {
    // State is only touched while the component instance that asked is still mounted.
    const owner = lifetime.current?.signal;
    const gone = () => !owner || owner.aborted;
    try {
      const data = await api<SessionDetail>(`/sessions/${sessionId}`, { signal: timeoutSignal(undefined, owner) });
      if (gone()) return;
      rememberAttemptPolicy(sessionId, data.proctoring);
      setDetail(data);
      setError(null);
      applyLifecycle({ status: data.status, server_time: data.server_time, server_deadline: data.server_deadline });
      // B10: a running attempt must have questions; if the payload came without them
      // (race right after start), load again with backoff instead of showing "no questions".
      if (RUNNING_STATUSES.has(data.status) && data.exam.questions.length === 0) {
        const wait = QUESTION_RETRY_MS[Math.min(retryAttempt.current, QUESTION_RETRY_MS.length - 1)];
        retryAttempt.current += 1;
        if (retryTimer.current !== undefined) clearTimeout(retryTimer.current);
        retryTimer.current = setTimeout(() => void reload(), wait);
      } else {
        retryAttempt.current = 0;
      }
    } catch (cause) {
      if (gone() || isAbortError(cause)) return;
      setError(cause);
    } finally {
      if (!gone()) setLoading(false);
    }
  }, [sessionId, applyLifecycle]);

  useEffect(() => {
    setLoading(true);
    void reload();
  }, [reload]);

  const running = RUNNING_STATUSES.has(status);

  /**
   * Immediate heartbeat: after a long offline under the PAUSE policy the server extends the
   * deadline on the first request; returns the current server deadline (null on failure).
   */
  const pulse = useCallback(async (): Promise<string | null> => {
    try {
      const response = await api<LifecycleResponse>(`/sessions/${sessionId}/heartbeat`, {
        method: "POST",
        body: JSON.stringify(sensorsRef?.current ? { sensors: sensorsRef.current } : {}),
        signal: timeoutSignal(HEARTBEAT_TIMEOUT_MS, lifetime.current?.signal),
      });
      if (isAlive(lifetime)) applyLifecycle(response);
      return response.server_deadline ?? null;
    } catch {
      return null;
    }
  }, [sessionId, applyLifecycle, sensorsRef]);

  // Heartbeat every 10 s with the device state; every response re-anchors the clock.
  useEffect(() => {
    if (!running) return;
    return startHeartbeat(async () => {
      try {
        const response = await api<LifecycleResponse>(`/sessions/${sessionId}/heartbeat`, {
          method: "POST",
          body: JSON.stringify(sensorsRef?.current ? { sensors: sensorsRef.current } : {}),
          signal: timeoutSignal(HEARTBEAT_TIMEOUT_MS, lifetime.current?.signal),
        });
        if (isAlive(lifetime)) applyLifecycle(response);
      } catch (cause) {
        // 409: the attempt is no longer active (worker, proctor) — show the real state.
        if (isAlive(lifetime) && cause instanceof ApiError && cause.status === 409) await reload();
      }
    }, HEARTBEAT_MS);
  }, [running, sessionId, applyLifecycle, reload, sensorsRef]);

  // Reconnect: reconcile the event outbox, the clock and the answer versions.
  useEffect(() => {
    if (!running) return;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    const dispose = installReconnectSync(async () => {
      const result = await reconcileEvents(sessionId);
      if (!isAlive(lifetime)) return;
      applyLifecycle({
        status: result.status ?? undefined,
        server_time: result.serverTime ?? undefined,
        server_deadline: result.serverDeadline,
      });
      setLastReconcile({ versions: result.answerVersions, at: Date.now() });
      setReconnected(true);
      hideTimer = setTimeout(() => isAlive(lifetime) && setReconnected(false), 6_000);
      if (result.status && FINISHED_STATUSES.has(result.status)) await reload();
    });
    return () => {
      dispose();
      if (hideTimer !== undefined) clearTimeout(hideTimer);
    };
  }, [running, sessionId, applyLifecycle, reload]);

  // Timer driven by the server deadline and the server-time offset.
  useEffect(() => {
    if (!running || !serverDeadline) {
      setRemainingMs(Number.POSITIVE_INFINITY);
      return;
    }
    let previous = clock.remainingTo(serverDeadline);
    setRemainingMs(previous);
    // Дедлайн продлён (политика PAUSE после офлайна): предупреждение о конце времени снимается.
    if (previous > 0 && deadlineFired.current) {
      deadlineFired.current = false;
      setWarning(null);
    }
    const tick = () => {
      const current = clock.remainingTo(serverDeadline);
      setRemainingMs(current);
      const crossed = crossedThreshold(previous, current);
      if (crossed !== null) setWarning(crossed);
      if (current <= 0 && !deadlineFired.current) {
        deadlineFired.current = true;
        setWarning(0);
      }
      previous = current;
    };
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [running, serverDeadline, clock]);

  const onMessage = useCallback(
    (message: SocketMessage) => {
      // Контракт: все сообщения канала студента ретранслируются как событие окна, чтобы
      // компоненты прокторинга (сообщения проктора) не открывали второе WS-соединение.
      window.dispatchEvent(new CustomEvent(SESSION_MESSAGE_EVENT, { detail: { sessionId, message } }));
      const payload = message.payload ?? {};
      if (message.type === "session.status") {
        const deadline = payload.server_deadline;
        const next = typeof payload.status === "string" ? payload.status : undefined;
        applyLifecycle({
          status: next,
          server_deadline: typeof deadline === "string" || deadline === null ? deadline : undefined,
        });
        // B20: the attempt was closed elsewhere (worker, proctor) — load the stored result.
        if (next && FINISHED_STATUSES.has(next)) void reload();
      } else if (message.type === "exam.time_sync") {
        // ТЗ §18: серверное время и дедлайн попытки (при подключении и при старте).
        const deadline = payload.server_deadline;
        const next = typeof payload.status === "string" ? payload.status : undefined;
        applyLifecycle({
          status: next,
          server_time: typeof payload.server_time === "string" ? payload.server_time : undefined,
          server_deadline: typeof deadline === "string" || deadline === null ? deadline : undefined,
        });
        // Попытка закрыта, пока сокет был разорван (worker, проктор): показать итог.
        if (next && FINISHED_STATUSES.has(next)) void reload();
      } else if (message.type === "session.terminated") {
        applyLifecycle({ status: "TERMINATED" });
        void reload();
      } else if (message.type === "session.notice") {
        const code = typeof payload.code === "string" ? payload.code : "NOTICE";
        setNotices((current) => (current.includes(code) ? current : [...current, code]));
      }
    },
    [applyLifecycle, reload, sessionId],
  );
  const socketStatus = useSessionSocket(sessionId, onMessage, running);
  // Сообщения, опубликованные во время разрыва WS, сервер не повторяет: компоненты попытки
  // (сообщения проктора, запрос пересъёмки) перечитывают своё состояние по REST.
  useReconnectEffect(socketStatus, () => {
    window.dispatchEvent(new CustomEvent(SESSION_MESSAGE_EVENT, { detail: { sessionId, message: { type: "socket.reconnected" } } }));
  });

  const dismissNotice = useCallback((code: string) => {
    setNotices((current) => current.filter((item) => item !== code));
  }, []);

  const submit = useCallback(async () => {
    const owner = lifetime.current?.signal;
    const gone = () => !owner || owner.aborted;
    setSubmitting(true);
    try {
      const session = await api<Session>(`/sessions/${sessionId}/submit`, {
        method: "POST",
        signal: timeoutSignal(SUBMIT_TIMEOUT_MS, owner),
      });
      if (!gone()) {
        setStatus(session.status);
        setDetail((current) => (current ? { ...current, ...session, exam: current.exam } : current));
      }
      return session;
    } finally {
      if (!gone()) setSubmitting(false);
    }
  }, [sessionId]);

  return {
    detail,
    loading,
    error,
    status,
    serverDeadline,
    remainingMs,
    warning,
    notices,
    dismissNotice,
    socketStatus,
    online,
    reconnected,
    policy,
    lastReconcile,
    reload,
    pulse,
    applyLifecycle,
    submit,
    submitting,
    clock,
  };
}
