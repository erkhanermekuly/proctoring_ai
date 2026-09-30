/** Сетевые мелочи модулей прокторинга: каждый запрос с таймаутом (B9). */

export const PROCTORING_REQUEST_TIMEOUT_MS = 15_000;

/** AbortSignal, срабатывающий через `ms` (или при отмене `parent`). */
export function requestSignal(ms: number = PROCTORING_REQUEST_TIMEOUT_MS, parent?: AbortSignal | null): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(typeof DOMException === "function" ? new DOMException("Request timed out", "TimeoutError") : undefined);
  }, ms);
  controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", () => controller.abort(parent.reason), { once: true });
  }
  return controller.signal;
}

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
