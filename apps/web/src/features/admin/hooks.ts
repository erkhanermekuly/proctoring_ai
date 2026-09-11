/**
 * Общие хуки раздела администратора: состояние фильтров в URL, debounce, автообновление
 * с паузой на неактивной вкладке, защита от потери несохранённых изменений, копирование в буфер.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useToast } from '@/shared/ui/Toast';

/** Фильтры и вкладки хранятся в URL: страницу можно сохранить в закладки и переслать коллеге. */
export function useUrlState(defaults: Record<string, string> = {}) {
  const [params, setParams] = useSearchParams();
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;
  const get = useCallback((key: string) => params.get(key) ?? defaultsRef.current[key] ?? '', [params]);
  const set = useCallback(
    (patch: Record<string, string | number | undefined | null>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            const s = v === undefined || v === null ? '' : String(v);
            if (!s || s === defaultsRef.current[k]) next.delete(k);
            else next.set(k, s);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  return { get, set };
}

/** Отложенное значение — для поиска без запроса на каждое нажатие клавиши. */
export function useDebounced<T>(value: T, delay = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return debounced;
}

/**
 * Автообновление данных. На неактивной вкладке опрос приостанавливается,
 * при возврате выполняется однократное обновление.
 */
export function useAutoRefresh(reload: () => void | Promise<unknown>, intervalMs: number, enabled = true): boolean {
  const ref = useRef(reload);
  ref.current = reload;
  const [paused, setPaused] = useState(() => (typeof document === 'undefined' ? false : document.hidden));
  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => {
      const hidden = document.hidden;
      setPaused(hidden);
      if (!hidden) void ref.current();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const id = setInterval(() => {
      if (!document.hidden) void ref.current();
    }, intervalMs);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(id);
    };
  }, [intervalMs, enabled]);
  return paused && enabled;
}

/** Предупреждение при закрытии вкладки с несохранёнными изменениями. */
export function useUnsavedGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
}

/** Копирование значения (ID, ключ, URL) в буфер обмена с уведомлением. */
export function useCopy(): (value: string, label?: string) => Promise<void> {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  return useCallback(
    async (value: string, label?: string) => {
      try {
        await navigator.clipboard.writeText(value);
        toast.success(t('common:common.copied'), label);
      } catch {
        toast.error(t('common:errors.generic'));
      }
    },
    [toast, t],
  );
}

export interface BulkProgress { total: number; done: number; failed: number; running: boolean }

/** Массовые операции: последовательное выполнение с прогрессом и итоговым результатом. */
export function useBulkAction() {
  const [progress, setProgress] = useState<BulkProgress>({ total: 0, done: 0, failed: 0, running: false });
  const run = useCallback(async <T,>(items: T[], fn: (item: T) => Promise<unknown>) => {
    setProgress({ total: items.length, done: 0, failed: 0, running: true });
    let done = 0;
    let failed = 0;
    for (const item of items) {
      try {
        await fn(item);
        done += 1;
      } catch {
        failed += 1;
      }
      setProgress({ total: items.length, done, failed, running: true });
    }
    setProgress({ total: items.length, done, failed, running: false });
    return { done, failed };
  }, []);
  return { progress, run };
}
