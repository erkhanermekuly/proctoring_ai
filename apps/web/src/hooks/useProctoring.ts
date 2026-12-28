import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { DevicePolicy } from "../lib/examCore";
import type { LiveStreams } from "../lib/liveView";
import { ProctoringController, type ProctoringState } from "../lib/proctoringController";
import type { ProctoringSettings } from "../lib/types";

/** Состояние устройств для heartbeat (`POST /sessions/{id}/heartbeat {sensors}`). */
export interface SensorSnapshot {
  camera: string;
  microphone: string;
  screen: string;
  ai: string;
  ai_engine?: string | null;
  fps?: number | null;
  fullscreen?: boolean;
  visible?: boolean;
}

export interface ProctoringApi extends ProctoringState {
  acquireScreen: () => Promise<boolean>;
  /** B14: переподключить камеру после потери или неудачного подключения (из жеста пользователя). */
  reconnectCamera: () => Promise<boolean>;
  /** B4: повторно подключить недоступные обязательные камеру и микрофон. */
  retryDevices: () => Promise<boolean>;
  /** Войти в полноэкранный режим (из жеста пользователя); false — браузер отказал. */
  requestFullscreen: () => Promise<boolean>;
  /** Текущее состояние устройств для heartbeat. */
  sensors: SensorSnapshot;
  /** Перед сдачей: отправить очередь событий и дождаться фиксации клипов (best effort). */
  flush: () => Promise<void>;
  /**
   * Поток камеры, которым уже пользуется прокторинг (для превью «Ваша камера»); null, пока
   * камера не активна. Второй getUserMedia не открывается.
   */
  cameraStream: MediaStream | null;
  /** Camera and screen streams for the proctor's live view (the same tracks, never re-opened). */
  getLiveStreams: () => LiveStreams;
}

const IDLE: ProctoringState = {
  camera: "not_required",
  microphone: "not_required",
  screen: "not_required",
  ai: "unavailable",
  aiInfo: null,
  aiReason: null,
  fps: null,
  fullscreen: false,
  settings: null,
  cameraIssue: null,
  cameraAlerts: [],
  identityUnavailable: false,
};

export async function enterFullscreen(): Promise<boolean> {
  if (typeof document === "undefined") return false;
  if (document.fullscreenElement) return true;
  const element = document.documentElement;
  if (typeof element.requestFullscreen !== "function") return false;
  try {
    await element.requestFullscreen();
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts the proctoring controller for a session while `enabled` and releases all
 * media, workers and timers when disabled or unmounted. `settings` — блок `proctoring`
 * из GET /sessions/{id}; без него контроллер загружает его сам.
 */
export function useProctoring(
  sessionId: string | null,
  policy: DevicePolicy,
  enabled: boolean,
  armed: boolean,
  settings?: ProctoringSettings | null,
  /** Учётная запись студента: владелец локального шаблона лица (LOCAL_ONLY). */
  identityOwner?: string | null,
): ProctoringApi {
  const [state, setState] = useState<ProctoringState>(IDLE);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const controller = useRef<ProctoringController | null>(null);
  const settingsRef = useRef(settings ?? null);
  settingsRef.current = settings ?? settingsRef.current;
  const { requiresCamera, requiresMicrophone, requiresScreenShare } = policy;

  useEffect(() => {
    if (!sessionId || !enabled) {
      setState(IDLE);
      setCameraStream(null);
      return;
    }
    let owner: ProctoringController | null = null;
    const onState = (next: ProctoringState) => {
      setState(next);
      // The controller keeps its camera stream private; the preview reuses it read-only.
      const stream = next.camera === "active" && owner ? (owner["cameraStream"] ?? null) : null;
      setCameraStream((current) => (current === stream ? current : stream));
    };
    const instance = new ProctoringController(
      sessionId,
      { requiresCamera, requiresMicrophone, requiresScreenShare },
      onState,
      settingsRef.current,
      identityOwner ?? null,
    );
    owner = instance;
    controller.current = instance;
    setState(instance.state);
    instance.start().catch(() => undefined);
    return () => {
      instance.stop();
      owner = null;
      setCameraStream(null);
      if (controller.current === instance) controller.current = null;
    };
  }, [sessionId, enabled, requiresCamera, requiresMicrophone, requiresScreenShare, identityOwner]);

  useEffect(() => {
    controller.current?.setArmed(armed && enabled);
  }, [armed, enabled, sessionId]);

  const acquireScreen = useCallback(async () => {
    const instance = controller.current;
    if (!instance) return !requiresScreenShare;
    return instance.acquireScreen();
  }, [requiresScreenShare]);

  const reconnectCamera = useCallback(async () => (await controller.current?.reconnectCamera()) ?? false, []);
  const retryDevices = useCallback(async () => (await controller.current?.retryDevices()) ?? false, []);
  const requestFullscreen = useCallback(() => enterFullscreen(), []);

  const flush = useCallback(async () => {
    try {
      await controller.current?.flush();
    } catch {
      /* best effort: never blocks the submission */
    }
  }, []);

  const getLiveStreams = useCallback(
    () => controller.current?.liveStreams() ?? { camera: null, screen: null, screenRequired: requiresScreenShare },
    [requiresScreenShare],
  );

  const visible = typeof document !== "undefined" ? !document.hidden : undefined;
  const sensors = useMemo<SensorSnapshot>(
    () => ({
      camera: state.camera,
      microphone: state.microphone,
      screen: state.screen,
      ai: state.ai,
      ai_engine: state.aiInfo?.engine ?? null,
      fps: state.fps,
      fullscreen: state.fullscreen,
      visible,
    }),
    [state.camera, state.microphone, state.screen, state.ai, state.aiInfo, state.fps, state.fullscreen, visible],
  );

  return { ...state, acquireScreen, reconnectCamera, retryDevices, requestFullscreen, sensors, flush, cameraStream, getLiveStreams };
}
