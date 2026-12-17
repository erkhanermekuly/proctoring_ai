/** Сетевые мелочи модулей прокторинга: каждый запрос с таймаутом (B9). */
import { REQUEST_TIMEOUT_MS, timeoutSignal } from "../lib/time";

export const PROCTORING_REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;

/** AbortSignal, срабатывающий через `ms` (или при отмене `parent`). */
export const requestSignal = timeoutSignal;

/** Ждёт `task` не дольше `ms`; ошибки и таймаут не пробрасываются (best effort). */
export function settleWithin(task: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    task.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}
