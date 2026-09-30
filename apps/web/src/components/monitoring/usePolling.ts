import { useEffect, useRef } from "react";

/**
 * Периодически вызывает `callback`, пока `enabled`; в скрытой вкладке опрос приостанавливается,
 * при возврате выполняется сразу. Колбэк берётся последний, без перезапуска таймера.
 */
export function usePolling(callback: () => void, intervalMs: number, enabled = true): void {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    if (!enabled) return;
    const tick = () => {
      if (typeof document === "undefined" || !document.hidden) ref.current();
    };
    const timer = setInterval(tick, intervalMs);
    const onVisible = () => {
      if (!document.hidden) ref.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [intervalMs, enabled]);
}
