import { useEffect, useRef, useState } from "react";

import { connectSessionSocket, type SocketMessage, type SocketStatus } from "../lib/sessionSocket";

/**
 * Keeps one WebSocket per session id open while `enabled`, forwarding messages to
 * the latest `onMessage` without re-connecting when the callback identity changes.
 */
export function useSessionSocket(
  sessionId: string | null,
  onMessage: (message: SocketMessage) => void,
  enabled = true,
): SocketStatus {
  const [status, setStatus] = useState<SocketStatus>("closed");
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;

  useEffect(() => {
    if (!sessionId || !enabled) {
      setStatus("closed");
      return;
    }
    const dispose = connectSessionSocket(sessionId, {
      onMessage: (message) => handlerRef.current(message),
      onStatus: setStatus,
    });
    return () => {
      dispose();
    };
  }, [sessionId, enabled]);

  return status;
}
