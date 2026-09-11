/** Autosave: IndexedDB → сервер (батч, debounce), retry с backoff, offline-режим (ТЗ §11, §23). */
import { useCallback, useEffect, useRef, useState } from 'react';
import { answersStore } from './answersStore';
import { studentApi } from '../api';
import { ApiError } from '@/shared/api/client';

export type SaveState = 'idle' | 'saving' | 'saved' | 'pending' | 'offline' | 'locked';

export function useAutosave(sessionId: string, opts: { onLocked?: () => void; onDeadline?: () => void; onOnlineChange?: (online: boolean) => void }) {
  const [state, setState] = useState<SaveState>('idle');
  const [pendingCount, setPendingCount] = useState(0);
  const [online, setOnline] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushing = useRef(false);
  const backoff = useRef(1000);
  const wasOffline = useRef(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const flush = useCallback(
    async (source: 'online' | 'offline_sync' = 'online'): Promise<boolean> => {
      if (flushing.current) return false;
      flushing.current = true;
      try {
        const pending = await answersStore.pending(sessionId);
        setPendingCount(pending.length);
        if (pending.length === 0) {
          setState((s) => (s === 'locked' ? s : 'saved'));
          return true;
        }
        setState('saving');
        const res = await studentApi.saveAnswers(sessionId, pending.map((p) => ({ question_id: p.question_id, answer: p.answer, idempotency_key: p.idempotency_key, client_timestamp: p.client_timestamp })), wasOffline.current ? 'offline_sync' : source);
        for (const ack of res.results) {
          const p = pending.find((x) => x.question_id === ack.question_id);
          if (p && ack.accepted) await answersStore.ack(sessionId, p.question_id, p.idempotency_key, ack.version);
        }
        const left = await answersStore.pending(sessionId);
        setPendingCount(left.length);
        setState(left.length ? 'pending' : 'saved');
        backoff.current = 1000;
        if (!online || wasOffline.current) {
          wasOffline.current = false;
          setOnline(true);
          optsRef.current.onOnlineChange?.(true);
        }
        return left.length === 0;
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.code === 'session_locked' || e.status === 409 && e.code !== 'deadline_passed') {
            setState('locked');
            optsRef.current.onLocked?.();
            return false;
          }
          if (e.code === 'deadline_passed') {
            optsRef.current.onDeadline?.();
            return false;
          }
          if (e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 408) {
            setState('pending');
            return false;
          }
        }
        // сеть/5xx: offline-режим, повтор с backoff (потеря сети — не нарушение, ТЗ §23)
        wasOffline.current = true;
        if (online) {
          setOnline(false);
          optsRef.current.onOnlineChange?.(false);
        }
        setState('offline');
        const ids = (await answersStore.pending(sessionId)).map((p) => p.question_id);
        await answersStore.bumpAttempts(sessionId, ids);
        backoff.current = Math.min(30000, backoff.current * 2);
        return false;
      } finally {
        flushing.current = false;
      }
    },
    [sessionId, online],
  );

  const schedule = useCallback(
    (delay = 1000) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), delay);
    },
    [flush],
  );

  const save = useCallback(
    async (questionId: string, answer: Record<string, unknown> | null) => {
      await answersStore.put(sessionId, questionId, answer);
      setPendingCount((n) => n + 1);
      setState((s) => (s === 'locked' ? s : 'pending'));
      schedule(800);
    },
    [sessionId, schedule],
  );

  // периодический flush (retry) и восстановление после reconnect/перезагрузки страницы
  useEffect(() => {
    void flush();
    const id = setInterval(() => {
      void answersStore.pending(sessionId).then((p) => {
        if (p.length) void flush();
      });
    }, Math.max(3000, backoff.current));
    const onOnline = () => void flush('offline_sync');
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(id);
      window.removeEventListener('online', onOnline);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [flush, sessionId]);

  return { state, pendingCount, online, save, flush, setOnline: (v: boolean) => { if (!v) wasOffline.current = true; setOnline(v); } };
}
