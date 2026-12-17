/**
 * Server-time helpers. The exam timer is never driven by the local clock alone:
 * every API response that carries `server_time` re-anchors the offset, and the
 * deadline is converted with `deadline_local = now_local + (server_deadline - server_time)`.
 */

export const WARNING_THRESHOLDS_MS = [5 * 60_000, 60_000] as const;

export function parseServerDate(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  // The contract guarantees a trailing "Z"; be defensive about naive strings anyway.
  const normalized = /([zZ]|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`;
  return Date.parse(normalized);
}

/** Difference `server - local` in milliseconds at the moment the sample was taken. */
export function serverOffsetMs(serverTime: string, localNow: number = Date.now()): number {
  const server = parseServerDate(serverTime);
  return Number.isNaN(server) ? 0 : server - localNow;
}

/** Local epoch milliseconds at which the server deadline occurs. */
export function deadlineToLocal(
  serverDeadline: string,
  serverTime: string,
  localNow: number = Date.now(),
): number {
  const deadline = parseServerDate(serverDeadline);
  const server = parseServerDate(serverTime);
  if (Number.isNaN(deadline)) return Number.NaN;
  if (Number.isNaN(server)) return deadline;
  return localNow + (deadline - server);
}

export function remainingMs(deadlineLocal: number, localNow: number = Date.now()): number {
  if (Number.isNaN(deadlineLocal)) return Number.POSITIVE_INFINITY;
  return Math.max(0, deadlineLocal - localNow);
}

/**
 * Returns the warning threshold crossed between two consecutive timer ticks
 * (e.g. 300000 when the remaining time goes from 5:01 to 4:59), or null.
 */
export function crossedThreshold(
  previousMs: number,
  currentMs: number,
  thresholds: readonly number[] = WARNING_THRESHOLDS_MS,
): number | null {
  for (const threshold of thresholds) {
    if (previousMs > threshold && currentMs <= threshold) return threshold;
  }
  return null;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "--:--";
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Mutable clock that keeps the latest server offset and converts server timestamps. */
export class ServerClock {
  private offset = 0;
  private synced = false;

  sync(serverTime: string | null | undefined, localNow: number = Date.now()): void {
    if (!serverTime) return;
    const server = parseServerDate(serverTime);
    if (Number.isNaN(server)) return;
    this.offset = server - localNow;
    this.synced = true;
  }

  get isSynced(): boolean {
    return this.synced;
  }

  /** Current server time (epoch ms) estimated from the local clock and offset. */
  now(localNow: number = Date.now()): number {
    return localNow + this.offset;
  }

  /** Local epoch ms at which a server timestamp occurs. */
  toLocal(serverIso: string): number {
    const value = parseServerDate(serverIso);
    return Number.isNaN(value) ? Number.NaN : value - this.offset;
  }

  remainingTo(serverIso: string | null | undefined, localNow: number = Date.now()): number {
    if (!serverIso) return Number.POSITIVE_INFINITY;
    return remainingMs(this.toLocal(serverIso), localNow);
  }
}

/** Default request timeout for exam-delivery calls (autosave, heartbeat, detail). */
export const REQUEST_TIMEOUT_MS = 15_000;

/**
 * AbortSignal that fires after `ms` (reason `TimeoutError`) or when `parent` aborts
 * (the parent's reason is kept, so unmount aborts stay `AbortError`). Works without
 * `AbortSignal.timeout`/`AbortSignal.any`.
 */
export function timeoutSignal(ms: number = REQUEST_TIMEOUT_MS, parent?: AbortSignal | null): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(typeof DOMException === "function" ? new DOMException("Request timed out", "TimeoutError") : undefined);
  }, ms);
  const onParentAbort = () => controller.abort(parent?.reason);
  // Слушатель на долгоживущем parent (сигнал попытки) снимается вместе с таймером, иначе
  // каждый heartbeat оставлял бы на нём свой обработчик до конца экзамена.
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
    { once: true },
  );
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }
  return controller.signal;
}

/** Resolves after `ms`, or rejects with the signal's reason when it aborts first. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
