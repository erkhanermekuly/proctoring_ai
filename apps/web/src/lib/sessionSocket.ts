import { API_BASE, auth, refreshAccessToken } from "../api";
import { isServerClockSynced, serverNow, syncServerClock } from "../proctoring/clock";

export interface SocketMessage {
  type: string;
  session_id?: string;
  server_time?: string;
  payload?: Record<string, unknown>;
}

export type SocketStatus = "connecting" | "open" | "closed" | "unauthorized";

export interface SessionSocketHandlers {
  onMessage: (message: SocketMessage) => void;
  onStatus?: (status: SocketStatus) => void;
}

const MAX_BACKOFF_MS = 30_000;
const TOKEN_EXPIRED_CODE = 4401;
/** Токен, которому жить дольше этого, не «истёк»: 4401 означает отказ в доступе. */
const TOKEN_FRESH_MS = 60_000;

function socketUrl(sessionId: string): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${API_BASE}/ws/sessions/${encodeURIComponent(sessionId)}`;
}

function tokenIsFresh(): boolean {
  const now = isServerClockSynced() ? serverNow() : Date.now();
  return auth.getAccessExpiresAt() - now > TOKEN_FRESH_MS;
}

/**
 * Connects to `/ws/sessions/{id}`, authenticates with the in-memory access token and
 * reconnects with backoff. Close code 4401 triggers ONE token refresh only when the token
 * is (nearly) expired or the socket had been authorised before; a 4401 right after auth
 * with a fresh token means access is denied — no refresh storm. `ping`/`auth.ok` carry
 * `server_time`, which re-anchors the proctoring clock. Returns a disposer.
 */
export function connectSessionSocket(sessionId: string, handlers: SessionSocketHandlers): () => void {
  let socket: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshedSinceAuth = false;

  const setStatus = (status: SocketStatus) => {
    if (!stopped) handlers.onStatus?.(status);
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      open();
    }, delay);
  };

  const reconnectLater = () => {
    attempt += 1;
    schedule(Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 5)));
  };

  const handleUnauthorized = async (wasAuthorised: boolean) => {
    if (refreshedSinceAuth || (!wasAuthorised && tokenIsFresh())) {
      setStatus("unauthorized");
      return;
    }
    refreshedSinceAuth = true;
    try {
      if (await refreshAccessToken()) {
        schedule(250);
        return;
      }
      setStatus("unauthorized");
    } catch {
      refreshedSinceAuth = false;
      reconnectLater(); // network failure: try again later, keep the token
    }
  };

  const open = () => {
    if (stopped || typeof WebSocket === "undefined") return;
    const token = auth.getAccessToken();
    if (!token) {
      void handleUnauthorized(true);
      return;
    }
    setStatus("connecting");
    let current: WebSocket;
    try {
      current = new WebSocket(socketUrl(sessionId));
    } catch {
      reconnectLater();
      return;
    }
    socket = current;
    let authorised = false;
    current.onopen = () => {
      current.send(JSON.stringify({ type: "auth", access_token: token }));
    };
    current.onmessage = (event) => {
      let message: SocketMessage;
      try {
        message = JSON.parse(String(event.data)) as SocketMessage;
      } catch {
        return;
      }
      if (!message || typeof message.type !== "string") return;
      if (message.type === "auth.ok") {
        authorised = true;
        attempt = 0;
        refreshedSinceAuth = false;
        syncServerClock(message.server_time);
        setStatus("open");
        return;
      }
      if (message.type === "ping") {
        syncServerClock(message.server_time);
        return;
      }
      if (message.type === "exam.time_sync") {
        const serverTime = message.payload?.server_time;
        syncServerClock(typeof serverTime === "string" ? serverTime : undefined);
      }
      handlers.onMessage(message);
    };
    current.onerror = () => {
      /* onclose follows and drives the reconnect */
    };
    current.onclose = (event) => {
      if (socket === current) socket = null;
      if (stopped) return;
      setStatus("closed");
      if (event.code === TOKEN_EXPIRED_CODE) void handleUnauthorized(authorised);
      else reconnectLater();
    };
  };

  open();

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (socket) {
      socket.onclose = null;
      socket.close(1000, "client closed");
      socket = null;
    }
  };
}
