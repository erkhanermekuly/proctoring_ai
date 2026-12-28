import { CameraAlertTracker, sameAlerts, type CameraAlert } from "../proctoring/cameraAlerts";
import { AssistedIdentity } from "../proctoring/identity/assistedIdentity";
import { IDENTITY_MODEL_VERSION } from "../proctoring/identity/identityModel";
import { HybridContinuity } from "../proctoring/identity/hybridContinuity";
import { LocalIdentity } from "../proctoring/identity/localIdentity";
import { IdentityMonitor, createFrameGrabber, type IdentityFrame, type IdentityProbeResult } from "../proctoring/identityMonitor";
import { timeoutSignal } from "./time";
import { aiEnabled, loadProctoringSettings, normalizeSettings } from "../proctoring/settings";
import { API_BASE, api, apiFetch } from "../api";
import { sha256Hex } from "./sha256";
import { startAiPipeline, type AiInfo, type AiPipelineHandle, type AiStatus } from "./aiPipeline";
import type { DevicePolicy } from "./examCore";
import { EvidenceSession } from "./evidenceSession";
import type { LiveStreams } from "./liveView";
import {
  BROWSER_DETECTOR_EVENTS,
  EVIDENCE_TRIGGERS,
  flushEvents,
  loadSyncState,
  monitorBrowserEvents,
  monitorMediaTrack,
  monitorScreenShare,
  queueEvent,
  queueLocalEvent,
  startAudioMonitor,
  type AudioMonitorHandle,
  type ClientEvent,
} from "./proctoringCore";
import { isLocalProfile, rememberAttemptPolicy, serverMediaAllowed } from "../proctoring/sessionPolicy";
import { startVoiceMonitor, type VoiceMonitorHandle } from "../proctoring/voice/voiceMonitor";
import type { ProctoringSettings } from "./types";
import type { StudentIdentityStatus } from "./types/proctoring";

/** Битрейт видео полной записи, если сервер его не прислал (~1 МБ в минуту). */
const DEFAULT_RECORDING_BPS = 150_000;

export type DeviceState = "active" | "inactive" | "not_required" | "starting";
/** B14: камера пропала после работы (`lost`) или не подключилась, например после перезагрузки. */
export type CameraIssue = "lost" | "unavailable";

export interface ProctoringState {
  camera: DeviceState;
  microphone: DeviceState;
  screen: DeviceState;
  ai: AiStatus;
  /** Engine and model versions once the AI pipeline is ready. */
  aiInfo: AiInfo | null;
  /** Why AI is unavailable (engine error), for diagnostics — never shown as an accusation. */
  aiReason: string | null;
  fps: number | null;
  fullscreen: boolean;
  /** Итоговые настройки попытки (режим, детекторы, полноэкранный режим, копирование). */
  settings: ProctoringSettings | null;
  /** Обязательная камера не работает во время попытки: предупреждение и кнопка переподключения. */
  cameraIssue: CameraIssue | null;
  /** Что AI видит в кадре прямо сейчас (несколько человек, телефон, никого нет…) — для окна «Ваша камера». */
  cameraAlerts: CameraAlert[];
  /**
   * HYBRID_IDENTITY: опорного шаблона или модели на устройстве нет — непрерывность личности не
   * подтверждается. Не нарушение: личность проверяет сотрудник.
   */
  identityUnavailable: boolean;
}

// События уходят пачками каждые 3 с; триггеры evidence (несколько лиц, телефон, …) — сразу,
// чтобы проктор увидел инцидент без ожидания очередной пачки.
const EVENT_FLUSH_MS = 3_000;
const EVIDENCE_FLUSH_MS = 30_000;
const FPS_POLL_MS = 5_000;
const GESTURES = ["pointerdown", "keydown", "touchstart"] as const;
/** Сверка на устройстве раз в несколько секунд; в LOCAL_ONLY событие — после трёх несовпадений подряд. */
const LOCAL_IDENTITY_INTERVAL_MS = 3_000;
const LOCAL_IDENTITY_CONFIRMATIONS = 3;
const LOCAL_IDENTITY_RETRY_MS = 30_000;
/** Пауза между кадрами опорного шаблона: соседние кадры почти одинаковы. */
const TEMPLATE_FRAME_GAP_MS = 350;

const noop = () => undefined;

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

/**
 * Owns every browser resource used during an exam: media streams, monitors, the AI pipeline
 * and the evidence session (ring buffer, clips, upload queue). `stop()` releases everything;
 * pending clips are still uploaded in the background (late-upload window).
 *
 * LOCAL_ONLY (план, P0-02): камера, микрофон и локальные модели работают так же, но сессии
 * evidence нет вообще — ни кольцевого буфера, ни клипов, ни полной записи, ни очереди загрузок,
 * ни потоков для Live View. Наружу уходят только события закрытой схемы (queueLocalEvent).
 * Пока политика попытки неизвестна, разрешения на устройства не запрашиваются.
 */
export class ProctoringController {
  state: ProctoringState;
  private stopped = false;
  /** Events are queued only while armed (the session is IN_PROGRESS / TEMP_OFFLINE). */
  private armed = false;
  /** Политика попытки известна и мониторинг запущен. */
  private started = false;
  /** Попытка LOCAL_ONLY: медиа не покидает устройство. */
  private local = false;
  private settingsKnown: boolean;
  private settings: ProctoringSettings;
  private readonly abort = new AbortController();
  private cleanups: Array<() => void> = [];
  private cameraCleanups: Array<() => void> = [];
  private cameraStream: MediaStream | null = null;
  private microphoneStream: MediaStream | null = null;
  private screenStream: MediaStream | null = null;
  private ai: AiPipelineHandle | null = null;
  private identity: { observe(frame: IdentityFrame): void } | null = null;
  private localIdentity: LocalIdentity | null = null;
  /** HYBRID_IDENTITY: сверка с опорным шаблоном попытки, который живёт вне контроллера. */
  private hybrid = false;
  private continuity: HybridContinuity | null = null;
  private frameGrabber: ReturnType<typeof createFrameGrabber> | null = null;
  private audio: AudioMonitorHandle | null = null;
  private voice: VoiceMonitorHandle | null = null;
  private alerts = new CameraAlertTracker();
  private evidence: EvidenceSession | null = null;
  private readonly reported = new Set<string>();
  private timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(
    private readonly sessionId: string,
    private readonly policy: DevicePolicy,
    private readonly onState: (state: ProctoringState) => void,
    settings?: ProctoringSettings | null,
    /** Владелец локального шаблона лица (учётная запись студента) для сверки на устройстве. */
    private readonly identityOwner: string | null = null,
    private readonly createLocalIdentity: () => LocalIdentity = () => new LocalIdentity(),
  ) {
    this.settingsKnown = Boolean(settings);
    this.settings = normalizeSettings(settings ?? null);
    // Без камеры анализ изображения не нужен по условиям экзамена — это не сбой браузера.
    const ai: Pick<ProctoringState, "ai" | "aiReason"> = !policy.requiresCamera
      ? { ai: "not_required", aiReason: "CAMERA_NOT_REQUIRED" }
      : settings && !aiEnabled(this.settings)
        ? { ai: "disabled", aiReason: "POLICY" }
        : { ai: "starting", aiReason: null };
    this.state = {
      camera: policy.requiresCamera ? "starting" : "not_required",
      microphone: policy.requiresMicrophone ? "starting" : "not_required",
      screen: policy.requiresScreenShare ? "inactive" : "not_required",
      ...ai,
      aiInfo: null,
      fps: null,
      fullscreen: typeof document !== "undefined" && Boolean(document.fullscreenElement),
      settings: settings ? this.settings : null,
      cameraIssue: null,
      cameraAlerts: [],
      identityUnavailable: false,
    };
  }

  async start(): Promise<void> {
    if (this.stopped) return;
    if (!this.settingsKnown) {
      try {
        this.settings = await loadProctoringSettings(this.sessionId, this.abort.signal);
        this.settingsKnown = true;
      } catch {
        if (!this.stopped) this.update({
          ai: "unavailable", aiReason: "POLICY_SETTINGS_UNAVAILABLE", settings: null,
          camera: this.policy.requiresCamera ? "inactive" : "not_required",
          microphone: this.policy.requiresMicrophone ? "inactive" : "not_required",
        });
        return;
      }
      if (this.stopped) return;
      this.update({ settings: this.settings });
    }
    if (this.stopped) return;
    const attempt = rememberAttemptPolicy(this.sessionId, this.settings);
    if (!attempt || (attempt.profile === "SERVER_ASSISTED" && !serverMediaAllowed())) {
      // Профиль неизвестен или потерян: устройства не открываются, ничего не отправляется.
      this.update({
        ai: "unavailable", aiReason: "POLICY_UNKNOWN",
        camera: this.policy.requiresCamera ? "inactive" : "not_required",
        microphone: this.policy.requiresMicrophone ? "inactive" : "not_required",
      });
      return;
    }
    this.local = isLocalProfile(attempt.profile);
    this.hybrid = attempt.profile === "HYBRID_IDENTITY";
    this.started = true;
    if (!this.local) this.evidence ??= new EvidenceSession(this.sessionId);
    const feedback = this.settings.monitoring;
    if (feedback) this.alerts = new CameraAlertTracker({
      showMs: feedback.delay, clearMs: feedback.clearMs,
      objectMinConfidence: feedback.objectConfidence / 100, minQuality: feedback.minQuality / 100,
    });
    this.cleanups.push(
      monitorBrowserEvents(this.emit, {
        allowCopyPaste: this.settings.allow_copy_paste,
        fullscreenRequired: this.settings.require_fullscreen,
        onFullscreenChange: (fullscreen) => this.update({ fullscreen }),
      }),
    );
    this.cleanups.push(this.resumeAudioOnGesture());
    if (this.policy.requiresCamera && this.settings.detectors.head_pose) this.cleanups.push(this.watchTyping());
    // B11b: часы, выравнивание нумерации событий по серверу при старте и возобновлении.
    void loadSyncState(this.sessionId).catch(noop);
    if (this.policy.requiresCamera) await this.startCamera();
    if (this.policy.requiresMicrophone) await this.startMicrophone();
    if (this.stopped) return;
    this.timers.push(setInterval(() => flushEvents(this.sessionId).catch(noop), EVENT_FLUSH_MS));
    this.timers.push(setInterval(() => this.pollFps(), FPS_POLL_MS));
    const evidence = this.evidence;
    if (evidence) {
      // Только SERVER_ASSISTED: у попытки LOCAL_ONLY нет ни очереди загрузок, ни её повторов.
      this.timers.push(setInterval(() => void evidence.flushUploads(), EVIDENCE_FLUSH_MS));
      const online = () => void evidence.flushUploads();
      window.addEventListener("online", online);
      this.cleanups.push(() => window.removeEventListener("online", online));
      void evidence.flushUploads();
    }
    this.publish();
  }

  /** Start/stop queueing events; device states keep updating either way. */
  setArmed(armed: boolean): void {
    const wasArmed = this.armed;
    this.armed = armed;
    if (!armed || wasArmed || this.stopped || !this.started) return;
    flushEvents(this.sessionId).catch(noop);
    // Arming happens from the "start exam" gesture: AudioContext may resume now.
    void this.audio?.resume();
    void this.voice?.resume();
    this.voice?.reset();
    this.continuity?.begin();
    if (this.state.identityUnavailable) this.reportIdentityUnavailable();
    // B4: обязательное устройство недоступно при старте/возобновлении — фиксируется событие.
    if (this.policy.requiresCamera && this.state.camera === "inactive") {
      this.reportUnavailable("camera");
      this.update({ cameraIssue: this.state.cameraIssue ?? "unavailable" });
    }
    if (this.policy.requiresMicrophone && this.state.microphone === "inactive") this.reportUnavailable("microphone");
    // B11c: после перезагрузки демонстрация экрана не восстанавливается сама.
    if (this.policy.requiresScreenShare && this.state.screen !== "active") {
      this.emit({
        event_type: "SCREEN_SHARE_STOP",
        source: "sensor",
        started_at: new Date().toISOString(),
        payload: { kind: "screen", reason: "not_shared" },
      });
    }
  }

  /**
   * Streams already opened for proctoring, for the proctor's live view (WebRTC). Read-only: the
   * live view adds the same tracks to its peer connection and never stops them. Только для
   * SERVER_ASSISTED: у попытки LOCAL_ONLY потоков для передачи нет.
   */
  liveStreams(): LiveStreams {
    const screenRequired = this.policy.requiresScreenShare;
    if (!this.evidence) return { camera: null, screen: null, screenRequired };
    return { camera: this.cameraStream, screen: this.screenStream, screenRequired };
  }

  /** Перед сдачей: клипы последних секунд, очередь событий и загрузка клипов (best effort). */
  async flush(): Promise<void> {
    if (this.stopped || !this.started) return;
    if (this.evidence) await this.evidence.flushForSubmit();
    else await flushEvents(this.sessionId).catch(noop);
  }

  /** Must be called from a user gesture (getDisplayMedia requires transient activation). */
  async acquireScreen(): Promise<boolean> {
    if (this.stopped || !this.policy.requiresScreenShare) return !this.policy.requiresScreenShare;
    if (!this.started) return false;
    stopStream(this.screenStream);
    this.screenStream = null;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: "monitor" } as MediaTrackConstraints,
        audio: false,
      });
      const [track] = stream.getVideoTracks();
      const surface = (track?.getSettings() as MediaTrackSettings & { displaySurface?: string }).displaySurface;
      if (!track || (surface && surface !== "monitor") || this.stopped) {
        stopStream(stream);
        this.update({ screen: "inactive" });
        return false;
      }
      this.screenStream = stream;
      // B13: одна остановка показа — одно событие SCREEN_SHARE_STOP.
      this.cleanups.push(monitorScreenShare(stream, this.emit));
      this.update({ screen: "active" });
      return true;
    } catch {
      this.update({ screen: "inactive" });
      return false;
    }
  }

  /** B14: переподключение камеры после потери (жест пользователя). */
  async reconnectCamera(): Promise<boolean> {
    if (this.stopped || !this.policy.requiresCamera) return false;
    if (!this.settingsKnown) {
      await this.start();
      return this.state.camera === "active";
    }
    if (!this.started) return false;
    this.releaseCamera();
    this.reported.delete("camera");
    return this.startCamera();
  }

  /** Повторное подключение недоступных обязательных устройств (кнопка на шаге «Готовность»). */
  async retryDevices(): Promise<boolean> {
    if (this.stopped) return false;
    if (!this.settingsKnown) {
      await this.start();
      if (!this.settingsKnown || this.stopped) return false;
    }
    if (!this.started) return false;
    if (this.policy.requiresCamera && this.state.camera !== "active") await this.reconnectCamera();
    if (this.policy.requiresMicrophone && this.state.microphone !== "active") {
      this.audio?.stop();
      this.audio = null;
      this.voice?.stop();
      this.voice = null;
      stopStream(this.microphoneStream);
      this.microphoneStream = null;
      this.reported.delete("microphone");
      this.update({ microphone: "starting" });
      await this.startMicrophone();
    }
    const cameraOk = !this.policy.requiresCamera || this.state.camera === "active";
    const microphoneOk = !this.policy.requiresMicrophone || this.state.microphone === "active";
    return cameraOk && microphoneOk;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
    this.timers.forEach((timer) => clearInterval(timer));
    this.timers = [];
    [...this.cleanups, ...this.cameraCleanups].forEach((cleanup) => {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    });
    this.cleanups = [];
    this.cameraCleanups = [];
    this.evidence?.stop();
    this.ai?.stop();
    this.ai = null;
    this.identity = null;
    // Расшифрованный шаблон и временные признаки лица освобождаются вместе с воркером.
    this.localIdentity?.stop();
    this.localIdentity = null;
    this.frameGrabber?.close();
    this.frameGrabber = null;
    this.audio?.stop();
    this.audio = null;
    this.voice?.stop();
    this.voice = null;
    stopStream(this.cameraStream);
    stopStream(this.microphoneStream);
    stopStream(this.screenStream);
    this.cameraStream = null;
    this.microphoneStream = null;
    this.screenStream = null;
    if (!this.started) return;
    flushEvents(this.sessionId).catch(noop);
  }

  private update(patch: Partial<ProctoringState>): void {
    this.state = { ...this.state, ...patch };
    this.publish();
  }

  private publish(): void {
    if (!this.stopped) this.onState(this.state);
  }

  private aiAllowed(): boolean {
    return aiEnabled(this.settings);
  }

  private readonly emit = (event: ClientEvent): void => {
    if (this.stopped) return;
    switch (event.event_type) {
      case "CAMERA_LOST":
        this.onCameraLost();
        break;
      case "MIC_LOST":
        this.update({ microphone: "inactive" });
        break;
      case "SCREEN_SHARE_STOP":
      case "SCREEN_TRACK_ENDED":
        this.update({ screen: "inactive" });
        break;
      default:
        break;
    }
    if (!this.armed || !this.started || !this.records(event.event_type)) return;
    if (this.local) {
      // Закрытая схема: в очередь попадают только тип, время и длительность события.
      queueLocalEvent(this.sessionId, event)
        .then(() => {
          if (EVIDENCE_TRIGGERS.has(event.event_type)) flushEvents(this.sessionId).catch(noop);
        })
        .catch(noop);
      return;
    }
    queueEvent(this.sessionId, event)
      .then((queued) => {
        if (!EVIDENCE_TRIGGERS.has(event.event_type)) return;
        if (queued.client_id) this.evidence?.trigger(`c:${queued.client_id}`, event.event_type);
        flushEvents(this.sessionId).catch(noop);
      })
      .catch(noop);
  };

  /** Фиксируется ли событие этого типа по настройкам попытки (детектор «Браузер и экран»). */
  private records(eventType: ClientEvent["event_type"]): boolean {
    if (this.settings.monitoring?.events[eventType] === false) return false;
    return this.settings.detectors.browser || !BROWSER_DETECTOR_EVENTS.has(eventType);
  }

  private onCameraLost(): void {
    const wasActive = this.state.camera === "active";
    this.ai?.stop();
    this.ai = null;
    this.identity = null;
    this.frameGrabber?.close();
    this.frameGrabber = null;
    void this.evidence?.detach();
    this.update({
      camera: "inactive",
      cameraIssue: wasActive ? "lost" : (this.state.cameraIssue ?? (this.armed ? "unavailable" : null)),
      fps: null,
      ai: this.aiAllowed() ? "unavailable" : "disabled",
      aiReason: "CAMERA_LOST",
    });
  }

  private reportUnavailable(kind: "camera" | "microphone"): void {
    if (this.reported.has(kind)) return;
    this.reported.add(kind);
    this.emit({
      event_type: kind === "camera" ? "CAMERA_LOST" : "MIC_LOST",
      source: "sensor",
      started_at: new Date().toISOString(),
      payload: { kind, reason: "unavailable" },
    });
  }

  private releaseCamera(): void {
    this.cameraCleanups.forEach((cleanup) => cleanup());
    this.cameraCleanups = [];
    this.ai?.stop();
    this.ai = null;
    this.identity = null;
    this.frameGrabber?.close();
    this.frameGrabber = null;
    void this.evidence?.detach();
    stopStream(this.cameraStream);
    this.cameraStream = null;
  }

  /** Поток для полной записи: видео камеры и (если открыт) звук микрофона. */
  private recordingStream(): MediaStream | null {
    if (this.stopped || !this.cameraStream) return null;
    const tracks = [...this.cameraStream.getVideoTracks(), ...(this.microphoneStream?.getAudioTracks() ?? [])].filter(
      (track) => track.readyState === "live",
    );
    return tracks.some((track) => track.kind === "video") ? new MediaStream(tracks) : null;
  }

  private async startCamera(): Promise<boolean> {
    this.update({ camera: "starting" });
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    } catch {
      // Идёт попытка (в т.ч. сразу после перезагрузки): студенту нужна кнопка переподключения.
      const cameraIssue = this.state.cameraIssue ?? (this.armed ? "unavailable" : null);
      this.update({ camera: "inactive", ai: this.aiAllowed() ? "unavailable" : "disabled", aiReason: "CAMERA_UNAVAILABLE", cameraIssue });
      if (this.armed) this.reportUnavailable("camera");
      return false;
    }
    if (this.stopped) {
      stopStream(stream);
      return false;
    }
    this.cameraStream = stream;
    stream.getVideoTracks().forEach((track) => this.cameraCleanups.push(monitorMediaTrack(track, "camera", this.emit)));
    this.update({ camera: "active", cameraIssue: null });
    await this.evidence?.attach(stream, () => !this.stopped && this.cameraStream === stream);
    if (this.settings.full_recording && !this.local) {
      this.evidence?.enableFullRecording(this.settings.recording_video_bps ?? DEFAULT_RECORDING_BPS, () => this.recordingStream());
    }
    // stop() или переподключение во время запуска записи: AI не запускается (утечка воркера).
    if (this.stopped || this.cameraStream !== stream) return false;
    if (this.aiAllowed()) this.startAi(stream);
    else this.update({ ai: "disabled", aiReason: "POLICY" });
    return true;
  }

  private async startMicrophone(): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch {
      this.update({ microphone: "inactive" });
      if (this.armed) this.reportUnavailable("microphone");
      return;
    }
    if (this.stopped) {
      stopStream(stream);
      return;
    }
    this.microphoneStream = stream;
    stream.getAudioTracks().forEach((track) => this.cleanups.push(monitorMediaTrack(track, "microphone", this.emit)));
    if (this.settings.detectors.audio) this.audio = startAudioMonitor(stream, this.emit);
    if (this.outsiderVoiceOn()) this.startVoice(stream);
    this.update({ microphone: "active" });
  }

  /**
   * Посторонний голос определяется сопоставлением речи с губами студента, поэтому нужны и
   * микрофон, и анализ камеры; отдельно отключается событием MULTIPLE_SPEAKERS в настройках.
   */
  private outsiderVoiceOn(): boolean {
    return this.policy.requiresCamera && this.policy.requiresMicrophone && this.aiAllowed()
      && this.settings.detectors.audio && this.records("MULTIPLE_SPEAKERS");
  }

  private startVoice(stream: MediaStream): void {
    this.voice = startVoiceMonitor(stream, {
      emit: this.emit,
      onActive: (at) => {
        if (this.armed) this.evidence?.extend("MULTIPLE_SPEAKERS", at);
      },
      onChange: (active) => {
        if (this.stopped || (active && !this.armed)) return;
        this.alerts.setOutsideVoice(active);
        const cameraAlerts = this.alerts.active().filter((alert) => alert === "outside_voice" || this.state.cameraAlerts.includes(alert));
        if (!sameAlerts(cameraAlerts, this.state.cameraAlerts)) this.update({ cameraAlerts });
      },
    });
  }

  /**
   * Пока студент печатает, взгляд вниз — это взгляд на клавиатуру, а не отведённый взгляд.
   * Запоминается только время последнего нажатия: ни клавиша, ни текст никуда не попадают.
   */
  private watchTyping(): () => void {
    const typed = (event: KeyboardEvent) => {
      // Зажатая клавиша не должна выключать проверку наклона.
      if (event.repeat) return;
      const now = Date.now();
      this.alerts.noteTyping(now);
      this.ai?.noteTyping(now);
    };
    window.addEventListener("keydown", typed, { capture: true, passive: true });
    return () => window.removeEventListener("keydown", typed, { capture: true });
  }

  /** B11d: AudioContext часто остаётся suspended — пробуем возобновить на любом жесте. */
  private resumeAudioOnGesture(): () => void {
    const resume = () => {
      void this.audio?.resume();
      void this.voice?.resume();
    };
    GESTURES.forEach((name) => window.addEventListener(name, resume, { capture: true, passive: true }));
    return () => GESTURES.forEach((name) => window.removeEventListener(name, resume, { capture: true }));
  }

  private startAi(stream: MediaStream): void {
    const { face, objects, head_pose: headPose } = this.settings.detectors;
    this.startIdentityMonitor(stream, face && this.records("IDENTITY_MISMATCH"));
    this.ai = startAiPipeline({
      stream,
      detectors: { face, objects, headPose, lips: this.outsiderVoiceOn() },
      objectMinConfidence: (this.settings.monitoring?.objectConfidence ?? 60) / 100,
      onEvent: this.emit,
      // Нарушение продолжается: клип evidence покрывает весь эпизод, а не только его начало.
      onEpisode: (type, at) => {
        if (this.armed && this.records(type) && EVIDENCE_TRIGGERS.has(type)) this.evidence?.extend(type, at);
      },
      onStatus: (ai, reason) => {
        if (ai !== "active") this.clearAlerts();
        if (this.state.camera === "inactive" && ai === "stopped") return;
        // Без детектора лица сверять нечего: та же техническая неопределённость.
        if (ai === "unavailable" && this.continuity) this.onContinuityLost();
        if (ai === "active" && this.continuity && !this.continuity.lost) this.update({ identityUnavailable: false });
        this.update({ ai, aiReason: reason ?? null });
      },
      onInfo: (aiInfo) => this.update({ aiInfo }),
      onObservation: (observation) => {
        if (this.armed || this.continuity?.needsTemplate) {
          this.identity?.observe({
            faceCount: observation.faceCount,
            face: observation.face,
            screenPose: observation.screenPose,
            quality: observation.quality,
            timestampMs: observation.timestampMs,
          });
        }
        if (observation.mouthGap !== undefined) this.voice?.observeMouth(observation.mouthGap, observation.timestampMs);
        // Подсказки только по включённым политикой детекторам.
        const next = this.alerts
          .observe(observation)
          .filter((alert) => {
            if (this.settings.monitoring?.alerts[alert] === false) return false;
            if (alert === "outside_voice") return this.armed;
            if (alert === "look_away") return this.armed && headPose;
            return alert === "phone" || alert === "book" ? objects : alert === "dark" || face;
          });
        if (!sameAlerts(next, this.state.cameraAlerts)) this.update({ cameraAlerts: next });
      },
    });
  }

  /**
   * Сверка лица в кадре с эталоном, снятым перед экзаменом: другой человек — IDENTITY_MISMATCH.
   * Кадры сравнивает устройство; сервер подтверждает личность в начале попытки, при подозрении
   * и изредка для контроля (`AssistedIdentity`), поэтому нагрузка почти не зависит от числа студентов.
   */
  private startIdentityMonitor(stream: MediaStream, faceDetectorOn: boolean): void {
    const [track] = stream.getVideoTracks();
    // LOCAL_ONLY: кадр на сервер не отправляется никогда; сверка идёт на устройстве.
    if (this.local) {
      if (faceDetectorOn && this.hybrid) this.startHybridIdentityMonitor();
      else if (faceDetectorOn) this.startLocalIdentityMonitor();
      return;
    }
    if (!faceDetectorOn || !track || typeof document?.createElement !== "function") return;
    const grabber = createFrameGrabber(track);
    this.frameGrabber = grabber;
    const local = typeof Worker === "undefined" ? null : (this.localIdentity ??= this.createLocalIdentity());
    const owner = this.identityOwner ?? this.sessionId;
    const assisted = new AssistedIdentity({
      // Пока модель загружается, проверка не ждёт её: до готовности решает сервер.
      verifyLocally: async (crop) =>
        local?.status === "ready" ? local.verify(owner, crop, true) : { decision: "UNAVAILABLE", reason: "ENGINE" },
      forgetBaseline: () => local?.forget(),
      grabPhoto: grabber.grab,
      askServer: (photo) => this.probeOnServer(photo),
    });
    const monitor = new IdentityMonitor<{ crop: ArrayBuffer | null }>({
      emit: (event) => {
        if (this.armed && this.identity === monitor) this.emit(event);
      },
      onMismatchChange: (active) => {
        if (!this.armed || this.identity !== monitor) return;
        if (this.settings.monitoring?.alerts.identity_mismatch === false) return;
        this.alerts.setMismatch(active);
        const others = this.state.cameraAlerts.filter((alert) => alert !== "identity_mismatch");
        this.update({ cameraAlerts: active ? ["identity_mismatch", ...others] : others });
      },
      grabFrame: async () => ({ crop: (await this.ai?.faceCrop()) ?? null }),
      onActive: (at) => {
        if (this.armed && this.identity === monitor) this.evidence?.extend("IDENTITY_MISMATCH", at);
      },
      probe: ({ crop }) => assisted.check(crop),
      intervalMs: LOCAL_IDENTITY_INTERVAL_MS,
    });
    this.identity = monitor;
  }

  /** Одна серверная сверка снимка с эталоном (`POST /sessions/{id}/identity-probe`). */
  private async probeOnServer(photo: Blob): Promise<IdentityProbeResult> {
    const response = await apiFetch(`${API_BASE}/sessions/${this.sessionId}/identity-probe`, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg", "X-Content-Sha256": await sha256Hex(photo) },
      body: photo,
      signal: timeoutSignal(10_000, this.abort.signal),
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get("Retry-After"));
      const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 1_000;
      return { decision: "UNAVAILABLE", similarity: null, retryAfterMs };
    }
    if (!response.ok) throw new Error(`identity probe ${response.status}`);
    const body = (await response.json()) as { decision: IdentityProbeResult["decision"]; similarity?: number | null };
    return { decision: body.decision, similarity: body.similarity ?? null };
  }

  /**
   * Сверка на устройстве (план, P0-05). Выровненное лицо берётся из того же кадра, по которому
   * AI-воркер нашёл лицо, и сравнивается в отдельном воркере с защищённым шаблоном; если
   * доверенного шаблона нет, первые пригодные кадры попытки образуют опорный снимок в памяти
   * (только непрерывность присутствия). Событие фиксируется после нескольких несовпадений
   * подряд; темнота, поворот головы, сбой камеры или модели несовпадением не считаются.
   */
  private startLocalIdentityMonitor(): void {
    const owner = this.identityOwner;
    if (!owner || typeof Worker === "undefined") return;
    const identity = (this.localIdentity ??= this.createLocalIdentity());
    const monitor = new IdentityMonitor<ArrayBuffer>({
      emit: (event) => {
        if (this.armed && this.identity === monitor) this.emit(event);
      },
      onMismatchChange: (active) => {
        if (!this.armed || this.identity !== monitor) return;
        if (this.settings.monitoring?.alerts.identity_mismatch === false) return;
        this.alerts.setMismatch(active);
        const others = this.state.cameraAlerts.filter((alert) => alert !== "identity_mismatch");
        this.update({ cameraAlerts: active ? ["identity_mismatch", ...others] : others });
      },
      grabFrame: () => this.ai?.faceCrop() ?? Promise.resolve(null),
      probe: async (crop) => {
        const result = await identity.verify(owner, crop, true);
        return {
          decision: result.decision,
          similarity: null,
          retryAfterMs: result.decision === "UNAVAILABLE" ? LOCAL_IDENTITY_RETRY_MS : undefined,
        };
      },
      confirmations: LOCAL_IDENTITY_CONFIRMATIONS,
      intervalMs: LOCAL_IDENTITY_INTERVAL_MS,
      modelVersion: IDENTITY_MODEL_VERSION,
    });
    this.identity = monitor;
  }

  /**
   * HYBRID_IDENTITY (ADR-013, HYB-04): сверка с опорным шаблоном попытки. До старта монитор
   * получает кадры, только пока шаблона нет; серверная сверка отсюда не вызывается никогда.
   */
  private startHybridIdentityMonitor(): void {
    this.continuity ??= new HybridContinuity({
      sessionId: this.sessionId,
      resumed: this.armed,
      confirmationMethod: async () =>
        (
          await api<StudentIdentityStatus>(`/me/sessions/${this.sessionId}/identity-status`, {
            signal: timeoutSignal(10_000, this.abort.signal),
          })
        ).confirmation_method ?? null,
      onLost: () => this.onContinuityLost(),
    });
    const continuity = this.continuity;
    const crop = () => this.ai?.faceCrop() ?? Promise.resolve(null);
    const nextCrop = async () => {
      await new Promise((resolve) => setTimeout(resolve, TEMPLATE_FRAME_GAP_MS));
      return this.stopped ? null : crop();
    };
    const monitor = new IdentityMonitor<ArrayBuffer>({
      emit: (event) => {
        if (this.armed && this.identity === monitor) this.emit(event);
      },
      onMismatchChange: (active) => {
        if (this.identity === monitor) this.showMismatch(active);
      },
      grabFrame: crop,
      probe: (frame) => continuity.probe(frame, nextCrop),
      confirmations: LOCAL_IDENTITY_CONFIRMATIONS,
      intervalMs: LOCAL_IDENTITY_INTERVAL_MS,
      modelVersion: IDENTITY_MODEL_VERSION,
    });
    this.identity = monitor;
    if (typeof Worker === "undefined") this.onContinuityLost();
    else if (this.armed) continuity.begin();
  }

  private showMismatch(active: boolean): void {
    if (!this.armed || this.settings.monitoring?.alerts.identity_mismatch === false) return;
    this.alerts.setMismatch(active);
    const others = this.state.cameraAlerts.filter((alert) => alert !== "identity_mismatch");
    this.update({ cameraAlerts: active ? ["identity_mismatch", ...others] : others });
  }

  private onContinuityLost(): void {
    if (this.stopped) return;
    this.update({ identityUnavailable: true });
    if (this.armed) this.reportIdentityUnavailable();
  }

  /** Одно техническое событие за загрузку страницы; до старта экзамена оно откладывается. */
  private reportIdentityUnavailable(): void {
    if (this.reported.has("identity")) return;
    this.reported.add("identity");
    this.emit({
      event_type: "IDENTITY_UNAVAILABLE",
      source: "client_ai",
      started_at: new Date().toISOString(),
      payload: {},
    });
  }

  private clearAlerts(): void {
    this.alerts.reset();
    if (this.state.cameraAlerts.length > 0) this.update({ cameraAlerts: [] });
  }

  private pollFps(): void {
    const fps = this.ai?.fps() ?? null;
    if (fps !== this.state.fps) this.update({ fps });
  }
}
