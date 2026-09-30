import { useEffect, useState } from "react";

/** pending — asking; acquired — this tab runs the attempt; busy — another tab holds it;
 * unsupported — no Web Locks API (the guard is skipped). */
export type TabLockState = "pending" | "acquired" | "busy" | "unsupported";

const BUSY_NOTICE_DELAY_MS = 400;

/**
 * One attempt runs in one tab: the tab holds the Web Lock `exam-session-<id>` while the
 * exam flow is mounted. A second tab shows a neutral notice and queues for the lock, so it
 * takes over automatically once the first tab is closed.
 */
export function useExamTabLock(sessionId: string): TabLockState {
  const [state, setState] = useState<TabLockState>("pending");

  useEffect(() => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks || typeof locks.request !== "function") {
      setState("unsupported");
      return;
    }
    const name = `exam-session-${sessionId}`;
    const controller = new AbortController();
    let release: (() => void) | undefined;
    let busyTimer: ReturnType<typeof setTimeout> | undefined;
    setState("pending");

    const hold = (lock: Lock | null): Promise<void> | undefined => {
      if (controller.signal.aborted || !lock) return undefined;
      if (busyTimer !== undefined) clearTimeout(busyTimer);
      setState("acquired");
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };

    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (controller.signal.aborted) return undefined;
        if (lock) return hold(lock);
        // Held elsewhere (or by a remount that is releasing it): wait in the queue.
        busyTimer = setTimeout(() => {
          if (!controller.signal.aborted) setState((current) => (current === "acquired" ? current : "busy"));
        }, BUSY_NOTICE_DELAY_MS);
        void locks.request(name, { signal: controller.signal }, hold).catch(() => undefined);
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setState("unsupported");
      });

    return () => {
      controller.abort();
      if (busyTimer !== undefined) clearTimeout(busyTimer);
      release?.();
    };
  }, [sessionId]);

  return state;
}
