import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/shared/api/client';

/** Простой хук загрузки данных с повторным запросом и статусами. */
export function useApi<T>(fn: () => Promise<T>, deps: unknown[] = [], opts: { enabled?: boolean; intervalMs?: number } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const enabled = opts.enabled ?? true;
  const reload = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    try {
      setData(await fnRef.current());
      setError(null);
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ...deps]);
  useEffect(() => {
    void reload();
  }, [reload]);
  useEffect(() => {
    if (!opts.intervalMs || !enabled) return;
    const id = setInterval(() => void reload(), opts.intervalMs);
    return () => clearInterval(id);
  }, [opts.intervalMs, enabled, reload]);
  return { data, error, loading, reload, setData };
}
