import { useEffect, useRef, useState } from "react";

import { LiveViewer, liveSupported, parseLiveSignal, type LiveQuality, type ViewerState } from "../../../lib/liveView";
import { connectSessionSocket } from "../../../lib/sessionSocket";

export interface LiveStreamState {
  state: ViewerState | "unsupported";
  camera: MediaStream | null;
  screen: MediaStream | null;
}

/** Повторные попытки, если браузер студента не ответил или соединение оборвалось. */
const RETRY_MS = [15_000, 30_000, 60_000];
const RETRY_STATES = new Set<ViewerState>(["no_response", "failed", "ended", "unavailable"]);

/**
 * Живой поток одной попытки для экрана проктора: свой WebSocket сессии (через него приходят
 * ответы браузера студента), WebRTC-соединение `LiveViewer` с нужным качеством и повтор с
 * увеличивающейся паузой. `active` — попытка идёт; `delayMs` разносит старты плиток стены,
 * чтобы 30 запросов не ушли одновременно. Видео идёт напрямую от студента и не записывается.
 */
export function useLiveStream(sessionId: string, active: boolean, quality: LiveQuality, delayMs = 0): LiveStreamState {
  const [state, setState] = useState<LiveStreamState["state"]>(liveSupported() ? "idle" : "unsupported");
  const [streams, setStreams] = useState<{ camera: MediaStream | null; screen: MediaStream | null }>({ camera: null, screen: null });
  const viewerRef = useRef<LiveViewer | null>(null);

  useEffect(() => {
    if (!active || !liveSupported()) return undefined;
    let disposed = false;
    let socketOpen = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const viewer = new LiveViewer(sessionId, {
      onState: (next) => {
        if (disposed) return;
        setState(next);
        if (next === "live") attempt = 0;
        if (RETRY_STATES.has(next)) schedule(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
      },
      onStreams: (next) => {
        if (!disposed) setStreams(next);
      },
    });
    viewerRef.current = viewer;

    function schedule(ms: number) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void start(), ms);
    }
    async function start() {
      if (disposed || !socketOpen) return;
      attempt += 1;
      try {
        await viewer.start(quality);
      } catch {
        if (!disposed) {
          setState("failed");
          schedule(RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
        }
      }
    }

    const closeSocket = connectSessionSocket(sessionId, {
      onMessage: (message) => {
        if (message.type !== "live.signal") return;
        const signal = parseLiveSignal(message.payload);
        if (signal) void viewer.handle(signal).catch(() => setState("failed"));
      },
      onStatus: (status) => {
        const wasOpen = socketOpen;
        socketOpen = status === "open";
        // Первое открытие — старт с задержкой плитки; переподключение — новый запрос.
        if (socketOpen && !wasOpen) schedule(attempt === 0 ? delayMs : 1_000);
      },
    });

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      viewer.stop();
      viewerRef.current = null;
      closeSocket();
      setStreams({ camera: null, screen: null });
      setState("idle");
    };
  }, [sessionId, active, quality, delayMs]);

  return { state, ...streams };
}
