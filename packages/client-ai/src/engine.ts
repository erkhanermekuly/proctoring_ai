/**
 * ProctoringEngine — сборка Client AI. Логика нарушений — порт OpenProctorAI 1:1 (ADR-022):
 * face-api.js + COCO-SSD, проверка раз в секунду (OpenProctorMonitor), шум по RMS, мгновенные нарушения
 * с дебаунсом, предупреждения студенту, evidence 15 с до + 5 с после каждого нарушения.
 * Остаётся по ТЗ: browser guard (§14), сенсоры, офлайн-очередь событий с seq/ack (§23),
 * шифрованный ring buffer evidence (§16). Транспорт (батчи событий, загрузка evidence) — в apps/web.
 */
import type { ClientProctoringEvent, SensorStatus } from '@proctoring/contracts';
import { SensorAggregator } from './sensor-status';
import { BrowserGuard } from './browser-guard';
import { Emitter } from './util/emitter';
import { createClock, toIso, type Clock } from './util/clock';
import { clamp01 } from './util/math';
import { instantEmission, type DetectorEmission } from './detectors/types';
import { EventQueue } from './events/queue';
import { emissionToEvent } from './events/factory';
import { EvidenceRecorder, OPENPROCTOR_VIDEO_MIME_CANDIDATES, type EvidenceClip } from './evidence/clip';
import { createChunkStore } from './evidence/store';
import { resolveDetectors, resolveEvidence, resolveModelVersions, type DetectorKey, type EngineConfig, type EvidenceConfig } from './config';
import { resolveSensitivity, type RuntimeSensitivityThresholds, type SensitivityConfig } from './openproctor/sensitivity';
import { OpenProctorMonitor, type MonitorProbes, type MonitorToggles } from './openproctor/monitor';
import { NoiseMonitor } from './openproctor/audio';
import { loadOpenProctorModels, type OpenProctorModels } from './openproctor/models';
import { captureSnapshot, createBrowserProbes, FACE_CHECK_OPTIONS, referenceDescriptor, verifyLivenessBlink } from './openproctor/probes';
import { euclideanDistance, FACE_MATCH_DISTANCE } from './openproctor/face';
import { VIOLATION_SPECS, type Violation, type WarningState } from './openproctor/violations';

export const CLIENT_AI_VERSION = '0.2.0-openproctor';

export type ModelState = 'disabled' | 'loading' | 'ready' | 'unavailable';

export interface BackendInfo {
  backend: 'webgl' | 'cpu' | 'off';
  fallback: boolean;
  reason: string;
  models: { face_api: ModelState; coco_ssd: ModelState };
}

export interface EngineError {
  scope: string;
  message: string;
  error?: unknown;
  fatal: boolean;
}

export type IdentityCheckKind = 'face_verify' | 'liveness_passive' | 'liveness_active';

export interface IdentityCheckOptions {
  referenceImage?: Blob | HTMLImageElement | HTMLCanvasElement;
  challenge?: { kind: string; timeout_s?: number };
  timeoutMs?: number;
}

export interface IdentityCheckResult {
  result: 'passed' | 'failed' | 'retry';
  /** face_verify: 1 − евклидово расстояние дескрипторов (порог OpenProctorAI 0.6 ⇔ confidence > 0.4). */
  confidence: number;
  quality_score: number;
  model_version: string | null;
  challenge: { kind: string } | null;
  reason: string | null;
  distance?: number;
  timestamp: string;
}

export interface EngineEvents extends Record<string, unknown> {
  event: ClientProctoringEvent;
  sensor: Partial<SensorStatus>;
  /** Предупреждение студенту (плашка статуса OpenProctorAI). */
  warning: WarningState;
  evidence: EvidenceClip;
  backend: BackendInfo;
  error: EngineError;
}

export interface EngineStreams {
  video?: MediaStream;
  audio?: MediaStream;
  screen?: MediaStream;
}

export type DetectorRuntimeState = 'enabled' | 'disabled' | 'unavailable' | 'no_stream';

export interface EngineStatus {
  running: boolean;
  monitoring: boolean;
  version: string;
  backend: BackendInfo['backend'];
  fallback: boolean;
  models: BackendInfo['models'];
  detectors: Record<DetectorKey, DetectorRuntimeState>;
  sensors: SensorStatus;
  warning: WarningState;
  sensitivity: SensitivityConfig;
  thresholds: RuntimeSensitivityThresholds | null;
  noiseRms: number;
  queue: { pending: number; lastSeq: number; ackedSeq: number };
  evidence: { kinds: string[]; pending: boolean };
  modelVersions: Record<string, string>;
  identityReference: boolean;
  guard: Record<string, boolean>;
}

const TAB_TYPES = new Set(['TAB_HIDDEN', 'WINDOW_BLUR']);
const EMPTY_WARNING: WarningState = { active: false, code: null, message: null, hints: [], holdUntil: 0 };

export class ProctoringEngine {
  readonly config: EngineConfig;
  readonly clock: Clock;
  private readonly emitter = new Emitter<EngineEvents>();
  private readonly sensors: SensorAggregator;
  private readonly queue: EventQueue;
  private readonly guard: BrowserGuard;
  private readonly modelVersions: Record<string, string>;
  private readonly sensitivity: SensitivityConfig;
  private readonly evidenceCfg: EvidenceConfig;
  private detectorsEnabled: Record<DetectorKey, boolean>;
  private models: OpenProctorModels | null = null;
  private modelStates: BackendInfo['models'] = { face_api: 'disabled', coco_ssd: 'disabled' };
  private monitor: OpenProctorMonitor | null = null;
  private noise: NoiseMonitor | null = null;
  private evidence: EvidenceRecorder | null = null;
  private video: HTMLVideoElement | null = null;
  private streams: EngineStreams = {};
  private running = false;
  private monitoring: boolean;
  private starting: Promise<void> | null = null;
  private housekeeping: ReturnType<typeof setInterval> | null = null;
  private reference: Float32Array | null = null;
  /** Эпизоды TAB_HIDDEN/WINDOW_BLUR, засчитанные как tab_switch (вне дебаунса OpenProctorAI). */
  private readonly acceptedTabEpisodes = new Map<string, string>();
  private errorCount = 0;
  private lastErrorAt = 0;

  constructor(config: EngineConfig) {
    this.config = config;
    this.clock = createClock(config.clockOffsetMs ?? 0);
    this.detectorsEnabled = resolveDetectors(config.detectors);
    this.sensitivity = resolveSensitivity(config.sensitivity);
    this.evidenceCfg = resolveEvidence(config.evidence);
    this.modelVersions = resolveModelVersions(config.modelVersions);
    this.monitoring = config.monitoring ?? true;
    this.sensors = new SensorAggregator({ emit: (s) => this.emitter.emit('sensor', s), now: () => this.clock.monoMs() });
    this.queue = new EventQueue({ sessionId: config.sessionId, persist: config.persistEvents, initialSeq: config.initialSeq });
    this.guard = new BrowserGuard({
      emit: (e) => this.onGuardEmission(e),
      now: () => this.clock.nowMs(),
      onSensor: (p) => this.sensors.update(p),
      blockCopyPaste: config.blockCopyPaste ?? false,
      requireFullscreen: config.requireFullscreen ?? false,
      document: config.document,
      window: config.window,
    });
    this.emitter.onHandlerError((error, event) => this.reportError('handler', error, false, String(event)));
  }

  // ------------------------------------------------------------ public API

  on<K extends keyof EngineEvents & string>(event: K, handler: (payload: EngineEvents[K]) => void): () => void {
    return this.emitter.on(event, handler);
  }

  off<K extends keyof EngineEvents & string>(event: K, handler: (payload: EngineEvents[K]) => void): void {
    this.emitter.off(event, handler);
  }

  get isRunning(): boolean {
    return this.running;
  }

  get isMonitoring(): boolean {
    return this.running && this.monitoring;
  }

  get eventQueue(): EventQueue {
    return this.queue;
  }

  get browserGuard(): BrowserGuard {
    return this.guard;
  }

  async start(streams: EngineStreams = {}): Promise<void> {
    if (this.running) return;
    if (this.starting) return this.starting;
    this.starting = this.doStart(streams).finally(() => (this.starting = null));
    return this.starting;
  }

  private async doStart(streams: EngineStreams): Promise<void> {
    this.running = true;
    this.streams = { ...streams };
    await this.queue.init().catch((e) => this.reportError('queue', e, false));

    // 1. модели face-api.js / COCO-SSD (недоступная модель не останавливает старт)
    // модель лица нужна и мониторингу, и идентификации перед экзаменом
    const wantFace = !!streams.video;
    const wantObjects = !!streams.video && this.detectorsEnabled.phone_object;
    this.modelStates = { face_api: wantFace ? 'loading' : 'disabled', coco_ssd: wantObjects ? 'loading' : 'disabled' };
    this.emitBackend();
    if (this.config.models !== undefined && this.config.models !== null) this.models = this.config.models;
    else if (wantFace || wantObjects) {
      this.models = await loadOpenProctorModels({
        modelsBaseUrl: this.config.modelsBaseUrl,
        modelVersions: this.modelVersions,
        face: wantFace,
        objects: wantObjects,
        onError: (scope, e) => this.reportError(scope, e, true),
      });
    }
    if (!this.running) return;
    if (wantFace) this.modelStates.face_api = this.models?.faceReady ? 'ready' : 'unavailable';
    if (wantObjects) this.modelStates.coco_ssd = this.models?.objectsReady ? 'ready' : 'unavailable';
    this.emitBackend();

    // 2. browser guard + сенсоры
    if (this.detectorsEnabled.browser_guard || this.detectorsEnabled.sensor_guard) {
      try {
        this.guard.start();
      } catch (e) {
        this.reportError('browser_guard', e, false);
      }
    }
    this.guard.attachVideo(streams.video ?? null);
    this.guard.attachAudio(streams.audio ?? null);
    if (streams.screen) this.guard.attachScreen(streams.screen);
    else this.sensors.update({ screen_share: 'off' });

    // 3. видео + монитор нарушений (раз в секунду)
    if (streams.video) await this.setupVideo(streams.video);
    const probes: MonitorProbes | null = this.config.probes ?? (this.models ? createBrowserProbes({ models: this.models, video: () => this.video, reference: () => this.reference, document: this.config.document }) : null);
    if (probes && (streams.video || this.config.probes)) {
      this.monitor = new OpenProctorMonitor({
        probes,
        sensitivity: this.sensitivity,
        toggles: this.monitorToggles(),
        now: () => this.clock.nowMs(),
        onViolation: (v) => this.onViolation(v),
        onWarning: (w) => this.emitter.emit('warning', w),
        onError: (scope, e) => this.reportError(scope, e, false),
      });
    }

    // 4. шум/голос (RMS каждые 500 мс)
    if (streams.audio && this.detectorsEnabled.voice_activity) {
      const noise = new NoiseMonitor({ stream: streams.audio, onSample: (rms) => this.onNoiseSample(rms), onError: (e) => this.reportError('audio', e, false) });
      if (await noise.start()) this.noise = noise;
    }

    // 5. evidence ring buffer (камера)
    await this.setupEvidence(streams);

    // 6. housekeeping 1 Гц: сегменты guard, ring buffer, сенсоры
    this.housekeeping = setInterval(() => void this.tick(), 1000);
    if (this.monitoring) this.monitor?.start();
    this.sensors.force();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.monitor?.stop();
    this.monitor = null;
    this.noise?.stop();
    this.noise = null;
    if (this.housekeeping) clearInterval(this.housekeeping);
    this.housekeeping = null;
    this.guard.stop();
    if (this.evidence) {
      await this.evidence.stop().catch((e) => this.reportError('evidence', e, false));
      this.evidence = null;
    }
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
      } catch {
        /* ignore */
      }
      this.video = null;
    }
    this.reference = null;
    this.acceptedTabEpisodes.clear();
    this.sensors.update({ ai_backend: 'off', ai_fps: 0 });
    this.sensors.force();
    this.sensors.dispose();
  }

  /**
   * Включение/выключение мониторинга нарушений (OpenProctorAI проверяет только на экране экзамена).
   * Вне мониторинга события не ставятся в очередь: до IN_PROGRESS сервер их не принимает.
   */
  setMonitoring(active: boolean): void {
    if (this.monitoring === active) return;
    this.monitoring = active;
    if (!this.running) return;
    if (active) this.monitor?.start();
    else this.monitor?.stop();
  }

  /** Явный запрос evidence (проктор/приложение). */
  requestEvidence(reason: string): void {
    this.evidence?.trigger(`manual:${reason}`, this.clock.nowMs());
  }

  attachScreen(stream: MediaStream): void {
    this.streams.screen = stream;
    this.guard.attachScreen(stream);
  }

  detachScreen(): void {
    this.streams.screen = undefined;
    this.guard.detachScreen();
  }

  reportNetwork(lost: boolean): void {
    this.guard.reportNetwork(lost);
  }

  requestFullscreen(el?: Element | null): Promise<boolean> {
    return this.guard.requestFullscreen(el);
  }

  /** Подтверждение сервера: события с seq ≤ ackedSeq удаляются из персистентной очереди (ТЗ §23). */
  ackEvents(ackedSeq: number): number {
    return this.queue.ack(ackedSeq);
  }

  setClockOffset(offsetMs: number): void {
    this.clock.setOffset(offsetMs);
  }

  setEnabledDetectors(map: Record<string, boolean>): void {
    this.detectorsEnabled = resolveDetectors({ ...this.detectorsEnabled, ...map });
    this.monitor?.setToggles(this.monitorToggles());
  }

  /** Эталон лица для сверки во время экзамена (фото профиля; как profileDescriptorRef OpenProctorAI). */
  async setIdentityReference(image: Blob | HTMLImageElement | HTMLCanvasElement): Promise<boolean> {
    if (!this.models?.faceReady) return false;
    const descriptor = await referenceDescriptor(this.models, image, this.doc()).catch(() => null);
    if (descriptor && (this.config.keepReferenceEmbedding ?? true)) this.reference = descriptor;
    return descriptor !== null;
  }

  /** Удалить эталонный дескриптор из памяти (например, по требованию privacy). */
  clearIdentityReference(): void {
    this.reference = null;
  }

  getStatus(): EngineStatus {
    const detectors = {} as Record<DetectorKey, DetectorRuntimeState>;
    for (const key of Object.keys(this.detectorsEnabled) as DetectorKey[]) detectors[key] = this.detectorState(key);
    return {
      running: this.running,
      monitoring: this.isMonitoring,
      version: CLIENT_AI_VERSION,
      backend: this.effectiveBackend(),
      fallback: this.effectiveFallback(),
      models: { ...this.modelStates },
      detectors,
      sensors: this.sensors.current,
      warning: this.monitor?.warningState ?? EMPTY_WARNING,
      sensitivity: { ...this.sensitivity },
      thresholds: this.monitor?.runtimeThresholds ?? null,
      noiseRms: this.noise?.lastRms ?? 0,
      queue: { pending: this.queue.size, lastSeq: this.queue.lastSeq, ackedSeq: this.queue.ackedSeq },
      evidence: { kinds: this.evidence?.kinds ?? [], pending: this.evidence?.hasPending ?? false },
      modelVersions: { ...this.modelVersions },
      identityReference: this.reference !== null,
      guard: { ...this.guard.state },
    };
  }

  /**
   * Идентификация перед экзаменом (OpenProctorAI verifyFaceId): liveness — моргание или движение за 4.5 с;
   * face_verify — дескриптор эталона (160/0.5) против снимка камеры (160/0.4), совпадение при расстоянии < 0.6.
   */
  async runIdentityCheck(kind: IdentityCheckKind, opts: IdentityCheckOptions = {}): Promise<IdentityCheckResult> {
    const modelVersion = this.modelVersions.face_api ?? null;
    const base = { confidence: 0, quality_score: 0, model_version: modelVersion, challenge: null, timestamp: toIso(this.clock.nowMs()) };
    if (!this.running || !this.video) return { ...base, result: 'retry', reason: 'no_video' };
    const models = this.models;
    if (!models?.faceReady) return { ...base, result: 'retry', reason: 'model_unavailable', challenge: kind === 'liveness_active' ? { kind: 'blink' } : null };
    if (kind === 'liveness_passive') {
      // присутствие одним снимком (ADR-024): живое лицо в кадре — пройдено, без задания и ожидания
      const doc = this.doc();
      if (!doc) return { ...base, result: 'retry', reason: 'no_document' };
      const snap = await captureSnapshot(this.video, doc);
      const face = await models.detectSingleFace(snap, { ...FACE_CHECK_OPTIONS, landmarks: true });
      if (!face) return { ...base, result: 'retry', reason: 'no_face' };
      const score = Math.round(clamp01(face.score) * 1000) / 1000;
      return { result: 'passed', confidence: score, quality_score: score, model_version: modelVersion, challenge: null, reason: null, timestamp: toIso(this.clock.nowMs()) };
    }
    if (kind === 'liveness_active') {
      const outcome = await verifyLivenessBlink(models, this.video, opts.timeoutMs ?? 4500);
      return {
        result: outcome.passed ? 'passed' : 'failed',
        confidence: outcome.passed ? 1 : 0,
        quality_score: 1,
        model_version: modelVersion,
        challenge: { kind: 'blink' },
        reason: outcome.passed ? (outcome.blinked ? 'blink' : 'movement') : 'no_blink_or_movement',
        timestamp: toIso(this.clock.nowMs()),
      };
    }
    let reference = this.reference;
    if (opts.referenceImage) {
      const d = await referenceDescriptor(models, opts.referenceImage, this.doc()).catch(() => null);
      if (!d) return { ...base, result: 'retry', reason: 'reference_no_face' };
      reference = d;
      if (this.config.keepReferenceEmbedding ?? true) this.reference = d;
    }
    if (!reference) return { ...base, result: 'retry', reason: 'no_reference' };
    const doc = this.doc();
    if (!doc) return { ...base, result: 'retry', reason: 'no_document' };
    try {
      const snap = await captureSnapshot(this.video, doc);
      const face = await models.detectSingleFace(snap, { ...FACE_CHECK_OPTIONS, landmarks: true, descriptor: true });
      if (!face?.descriptor) return { ...base, result: 'retry', reason: 'no_face' };
      const distance = euclideanDistance(reference, face.descriptor);
      const passed = distance < FACE_MATCH_DISTANCE;
      return {
        result: passed ? 'passed' : 'failed',
        confidence: Math.round(clamp01(1 - distance) * 1000) / 1000,
        quality_score: Math.round(clamp01(face.score) * 1000) / 1000,
        model_version: modelVersion,
        challenge: null,
        reason: passed ? null : 'face_mismatch',
        distance: Math.round(distance * 1000) / 1000,
        timestamp: toIso(this.clock.nowMs()),
      };
    } catch (e) {
      this.reportError('identity', e, false);
      return { ...base, result: 'retry', reason: 'capture_failed' };
    }
  }

  // ------------------------------------------------------------ нарушения / события / evidence

  private onViolation(v: Violation): void {
    if (!this.isMonitoring) return;
    const spec = VIOLATION_SPECS[v.type];
    const emission = instantEmission(spec.eventType, spec.detector, v.atMs, {
      confidence: v.confidence,
      quality: 1,
      payload: { op_type: v.type, op_severity: spec.opSeverity, ...(v.details ? { details: v.details } : {}), ...(v.payload ?? {}) },
    });
    const queued = this.enqueue(emission);
    if (queued) this.evidence?.trigger(`violation:${v.type}`, v.atMs, [queued.client_event_id]);
  }

  private onNoiseSample(rms: number): void {
    if (!this.isMonitoring || !this.monitor || !this.sensitivity.detectNoise) return;
    if (rms > this.monitor.runtimeThresholds.audioRmsThreshold) this.monitor.reportNoise(rms);
  }

  /**
   * События browser guard. TAB_HIDDEN / WINDOW_BLUR — как tab_switch OpenProctorAI: засчитывается только эпизод,
   * начавшийся вне дебаунса tabSwitchDebounceMs (предупреждение 4.5 с и evidence в момент начала).
   */
  private onGuardEmission(emission: DetectorEmission): void {
    if (!this.isMonitoring) return;
    if (TAB_TYPES.has(emission.eventType)) {
      if (emission.phase === 'open') {
        const reason = emission.eventType === 'TAB_HIDDEN' ? 'tab_hidden' : 'window_blur';
        if (this.monitor ? this.monitor.reportTabSwitch(reason) : true) {
          this.acceptedTabEpisodes.set(emission.episodeId, reason);
          this.evidence?.trigger('violation:tab_switch', emission.startedAtMs);
        }
        return;
      }
      const reason = this.acceptedTabEpisodes.get(emission.episodeId);
      if (!reason) return;
      if (emission.phase === 'close') this.acceptedTabEpisodes.delete(emission.episodeId);
      const queued = this.enqueue({ ...emission, confidence: 0.95, payload: { ...emission.payload, op_type: 'tab_switch', op_severity: VIOLATION_SPECS.tab_switch.opSeverity, details: reason } });
      if (queued) this.evidence?.attachEventId(queued.client_event_id);
      return;
    }
    if (emission.phase === 'open') return;
    this.enqueue(emission);
  }

  private enqueue(emission: DetectorEmission): ClientProctoringEvent | null {
    const event = emissionToEvent(emission, { modelVersions: this.modelVersions });
    const queued = this.queue.push(event);
    if (!queued) return null;
    this.emitter.emit('event', queued);
    return queued;
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    const now = this.clock.nowMs();
    this.guard.tick(now);
    this.sensors.update({ ai_backend: this.effectiveBackend(), ai_fallback: this.effectiveFallback(), ai_fps: this.monitor?.isActive ? 1 : 0 });
    if (this.evidence) await this.evidence.tick(now).catch((e) => this.reportError('evidence', e, false));
  }

  private async setupEvidence(streams: EngineStreams): Promise<void> {
    if (!streams.video) return;
    if (typeof MediaStream === 'undefined' || typeof (globalThis as { MediaRecorder?: unknown }).MediaRecorder === 'undefined') {
      this.reportError('evidence', new Error('MediaRecorder недоступен — evidence отключён'), false);
      return;
    }
    const recorder = new EvidenceRecorder({
      preSeconds: this.evidenceCfg.preSeconds,
      postSeconds: this.evidenceCfg.postSeconds,
      clock: this.clock,
      emit: (clip) => this.emitter.emit('evidence', clip),
      onError: (e) => this.reportError('evidence', e, false),
      storeFactory: (scope) => createChunkStore(scope),
      scopePrefix: this.config.sessionId,
      videoMimeCandidates: OPENPROCTOR_VIDEO_MIME_CANDIDATES,
      videoBitsPerSecond: 900_000,
    });
    this.evidence = recorder;
    try {
      // OpenProctorAI пишет только камеру, без звука и экрана
      await recorder.attach('evidence_video', new MediaStream([...streams.video.getVideoTracks()]));
    } catch (e) {
      this.reportError('evidence', e, false);
    }
  }

  // ------------------------------------------------------------ helpers

  private monitorToggles(): MonitorToggles {
    const d = this.detectorsEnabled;
    return {
      objects: d.phone_object && this.modelStates.coco_ssd !== 'unavailable',
      multipleFaces: d.multiple_faces,
      faceMissing: d.face_presence,
      faceSubstitution: d.identity_drift,
      // ветка взгляда OpenProctorAI (нос + глаза) ↔ GAZE_AWAY; сервер учитывает GAZE_AWAY только при gaze_proxy (§27)
      gaze: d.gaze_proxy,
    };
  }

  private async setupVideo(stream: MediaStream): Promise<void> {
    const doc = this.doc();
    if (!doc) return;
    try {
      const v = doc.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.setAttribute('playsinline', '');
      v.srcObject = stream;
      this.video = v;
      const ready = new Promise<void>((resolve) => {
        if (v.readyState >= 2) resolve();
        else {
          v.addEventListener('loadedmetadata', () => resolve(), { once: true });
          setTimeout(resolve, 3000);
        }
      });
      const played = v.play();
      if (played && typeof played.catch === 'function') played.catch((e: unknown) => this.reportError('video', e, false));
      await ready;
    } catch (e) {
      this.reportError('video', e, false);
    }
  }

  private doc(): Document | null {
    return this.config.document === undefined ? (typeof document !== 'undefined' ? document : null) : this.config.document;
  }

  private detectorState(key: DetectorKey): DetectorRuntimeState {
    if (!this.detectorsEnabled[key]) return 'disabled';
    if (key === 'browser_guard' || key === 'sensor_guard') return 'enabled';
    if (key === 'multiple_speakers' || key === 'scene_quality') return 'unavailable';
    if (key === 'voice_activity') return this.streams.audio ? (this.noise || !this.running ? 'enabled' : 'unavailable') : 'no_stream';
    if (!this.streams.video && !this.config.probes) return 'no_stream';
    if (key === 'phone_object') return this.modelStates.coco_ssd === 'unavailable' ? 'unavailable' : 'enabled';
    return this.modelStates.face_api === 'unavailable' ? 'unavailable' : 'enabled';
  }

  private effectiveBackend(): BackendInfo['backend'] {
    if (!this.running || !this.models) return 'off';
    if (!this.models.faceReady && !this.models.objectsReady) return 'off';
    return this.models.backend === 'off' ? 'cpu' : this.models.backend;
  }

  private effectiveFallback(): boolean {
    const unavailable = this.modelStates.face_api === 'unavailable' || this.modelStates.coco_ssd === 'unavailable';
    return unavailable || this.effectiveBackend() !== 'webgl';
  }

  private emitBackend(): void {
    const backend = this.effectiveBackend();
    const info: BackendInfo = {
      backend,
      fallback: this.effectiveFallback(),
      reason: backend === 'webgl' ? 'tfjs webgl' : backend === 'cpu' ? 'tfjs cpu (WebGL недоступен)' : 'модели не загружены',
      models: { ...this.modelStates },
    };
    this.sensors.update({ ai_backend: info.backend, ai_fallback: info.fallback });
    this.emitter.emit('backend', info);
  }

  private reportError(scope: string, error: unknown, fatal: boolean, detail?: string): void {
    // Троттлинг шумных ошибок: не более 1 в секунду после первых 20.
    const now = this.clock.monoMs();
    this.errorCount++;
    if (this.errorCount > 20 && now - this.lastErrorAt < 1000 && !fatal) return;
    this.lastErrorAt = now;
    const message = error instanceof Error ? error.message : String(error);
    this.emitter.emit('error', { scope, message: detail ? `${message} (${detail})` : message, error, fatal });
  }
}

export function createProctoringEngine(config: EngineConfig): ProctoringEngine {
  return new ProctoringEngine(config);
}

export function clampConfidence(v: number): number {
  return clamp01(v);
}
