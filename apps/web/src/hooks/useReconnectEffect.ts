import { useEffect, useRef } from "react";

import type { SocketStatus } from "../lib/sessionSocket";

/**
 * Calls `callback` when the socket opens again after having been open before (a reconnect,
 * not the first connection). Messages published while the socket was down are not replayed
 * by the server, so the caller reloads what it shows (messages, incidents, status) over REST.
 */
export function useReconnectEffect(status: SocketStatus, callback: () => void): void {
  const ref = useRef(callback);
  ref.current = callback;
  const wasOpen = useRef(false);
  const previous = useRef<SocketStatus>(status);
  useEffect(() => {
    if (status === "open" && previous.current !== "open" && wasOpen.current) ref.current();
    if (status === "open") wasOpen.current = true;
    previous.current = status;
  }, [status]);
}
