export type ProctoringEventType =
  | "TAB_HIDDEN" | "WINDOW_BLUR" | "FULLSCREEN_EXIT"
  | "SCREEN_SHARE_STOP" | "SCREEN_TRACK_ENDED" | "CAMERA_LOST" | "MIC_LOST"
  | "COPY_PASTE" | "NETWORK_LOST" | "IDENTITY_UNAVAILABLE" | "FACE_MISSING" | "MULTIPLE_FACES" | "IDENTITY_MISMATCH" | "HEAD_AWAY"
  | "PHONE_DETECTED" | "BOOK_PAPER_DETECTED" | "VOICE_ACTIVITY" | "MULTIPLE_SPEAKERS";

export type EventSeverity = "low" | "medium" | "high" | "technical";

/**
 * События детектора «Браузер и экран» (`detectors.browser`, admin.json
 * `policies.detectorHelp.browser`): уход с вкладки, выход из полноэкранного режима, остановка
 * демонстрации экрана. Выключенный политикой детектор их не фиксирует; технические события
 * (сеть, камера, микрофон) и копирование/вставка (`allow_copy_paste`) регулируются отдельно.
 */
export const BROWSER_DETECTOR_EVENTS: ReadonlySet<ProctoringEventType> = new Set<ProctoringEventType>([
  "TAB_HIDDEN",
  "WINDOW_BLUR",
  "FULLSCREEN_EXIT",
  "SCREEN_SHARE_STOP",
  "SCREEN_TRACK_ENDED",
]);

export interface ClientEvent {
  event_type: ProctoringEventType;
  source: "browser" | "sensor" | "client_ai";
  started_at: string;
  ended_at?: string | null;
  /**
   * Severity вычисляет сервер по `event_type` (см. docs/api/contracts.md); клиентское
   * значение игнорируется API и остаётся только как подсказка для локального UI.
   */
  severity?: EventSeverity;
  confidence?: number;
  quality_score?: number;
  /** Версия модели/детектора для событий `client_ai` (`face-v1`, `vad-rms-v1`, ...). */
  model_version?: string;
  payload: Record<string, unknown>;
}

export interface BrowserMonitorOptions {
  /** Вызывается при возврате сети (`online`): место для запуска reconcile/sync. */
  onOnline?: () => void;
  /** WINDOW_BLUR подавляется в течение этого окна после TAB_HIDDEN (по умолчанию 500 мс). */
  blurSuppressionMs?: number;
  /**
   * При переключении вкладки браузер шлёт `blur` раньше `visibilitychange`; отправка
   * WINDOW_BLUR откладывается на это время и отменяется, если вкладка стала скрытой.
   */
  blurDebounceMs?: number;
  /** Политика разрешает копирование/вставку: COPY_PASTE не фиксируется. */
  allowCopyPaste?: boolean;
  /** Полноэкранный режим обязателен политикой: только тогда выход фиксируется как событие. */
  fullscreenRequired?: boolean;
  /** Смена полноэкранного режима (для индикатора и кнопки «вернуться в полный экран»). */
  onFullscreenChange?: (active: boolean) => void;
}

const DEFAULT_BLUR_SUPPRESSION_MS = 500;
const DEFAULT_BLUR_DEBOUNCE_MS = 150;

export function monitorBrowserEvents(
  emit: (event: ClientEvent) => void,
  options: BrowserMonitorOptions = {},
): () => void {
  const suppressionMs = options.blurSuppressionMs ?? DEFAULT_BLUR_SUPPRESSION_MS;
  const debounceMs = options.blurDebounceMs ?? DEFAULT_BLUR_DEBOUNCE_MS;
  let lastHiddenAt = Number.NEGATIVE_INFINITY;
  let blurTimer: ReturnType<typeof setTimeout> | null = null;

  const send = (
    event_type: ProctoringEventType,
    severity: EventSeverity,
    payload: Record<string, unknown> = {},
    startedAt = Date.now(),
  ) => emit({ event_type, source: "browser", started_at: new Date(startedAt).toISOString(), severity, payload });

  const cancelBlur = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };
  const blurSuppressed = (at: number) => document.hidden || at - lastHiddenAt < suppressionMs;

  const visibility = () => {
    if (!document.hidden) return;
    lastHiddenAt = Date.now();
    // blur, за которым сразу следует скрытие вкладки, — то же самое переключение.
    cancelBlur();
    send("TAB_HIDDEN", "medium");
  };
  const blur = () => {
    const at = Date.now();
    if (blurTimer !== null || blurSuppressed(at)) return;
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (blurSuppressed(Date.now())) return;
      send("WINDOW_BLUR", "low", {}, at);
    }, debounceMs);
  };
  const fullscreen = () => {
    const active = Boolean(document.fullscreenElement);
    options.onFullscreenChange?.(active);
    if (!active && options.fullscreenRequired !== false) send("FULLSCREEN_EXIT", "medium");
  };
  const clipboard = (kind: "copy" | "paste" | "cut") => () => {
    if (!options.allowCopyPaste) send("COPY_PASTE", "low", { kind });
  };
  const copy = clipboard("copy");
  const paste = clipboard("paste");
  const cut = clipboard("cut");
  const offline = () => send("NETWORK_LOST", "technical");
  const online = () => options.onOnline?.();

  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("fullscreenchange", fullscreen);
  document.addEventListener("copy", copy);
  document.addEventListener("paste", paste);
  document.addEventListener("cut", cut);
  window.addEventListener("blur", blur);
  window.addEventListener("offline", offline);
  window.addEventListener("online", online);
  return () => {
    cancelBlur();
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("fullscreenchange", fullscreen);
    document.removeEventListener("copy", copy);
    document.removeEventListener("paste", paste);
    document.removeEventListener("cut", cut);
    window.removeEventListener("blur", blur);
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", online);
  };
}

export function monitorMediaTrack(
  track: MediaStreamTrack,
  kind: "camera" | "microphone" | "screen",
  emit: (event: ClientEvent) => void,
): () => void {
  const ended = () => emit({
    event_type: kind === "camera" ? "CAMERA_LOST" : kind === "microphone" ? "MIC_LOST" : "SCREEN_TRACK_ENDED",
    source: "sensor", started_at: new Date().toISOString(),
    severity: kind === "microphone" ? "technical" : "high", payload: { kind },
  });
  track.addEventListener("ended", ended);
  return () => track.removeEventListener("ended", ended);
}

/**
 * SCREEN_SHARE_STOP: студент остановил показ экрана (через UI браузера или закрыв окно).
 * Событие отправляется один раз на поток, когда завершается его видеодорожка.
 */
export function monitorScreenShare(
  stream: MediaStream,
  emit: (event: ClientEvent) => void,
): () => void {
  const tracks = stream.getVideoTracks();
  let emitted = false;
  const ended = () => {
    if (emitted) return;
    emitted = true;
    const settings = tracks[0]?.getSettings?.() as (MediaTrackSettings & { displaySurface?: string }) | undefined;
    emit({
      event_type: "SCREEN_SHARE_STOP",
      source: "sensor",
      started_at: new Date().toISOString(),
      severity: "high",
      payload: { kind: "screen", display_surface: settings?.displaySurface ?? null },
    });
  };
  tracks.forEach((track) => track.addEventListener("ended", ended));
  return () => tracks.forEach((track) => track.removeEventListener("ended", ended));
}

/**
 * Heartbeat `POST /sessions/{id}/heartbeat` каждые `intervalMs` (контракт: 10 с).
 * Пропускает тик, пока предыдущий запрос не завершён; ошибки отправки проглатываются —
 * потерю связи фиксируют `offline`/reconcile, а не heartbeat.
 */
export function startHeartbeat(send: () => Promise<unknown>, intervalMs = 10_000): () => void {
  let inFlight = false;
  let stopped = false;
  const tick = () => {
    if (inFlight || stopped) return;
    inFlight = true;
    void Promise.resolve()
      .then(() => send())
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
