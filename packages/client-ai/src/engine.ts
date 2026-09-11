/**
 * ProctoringEngine — сборка Client AI (ТЗ §12–§16, §23, §27): выбор backend, worker pool,
 * цикл кадров с адаптивным FPS, детекторы, аудио, browser guard, sensor aggregator,
 * локальный risk, encrypted ring buffer + evidence, identity/liveness.
 * Транспорт (батчи событий, загрузка evidence) — на стороне приложения (apps/web).
 */
import type { ClientProctoringEvent, SensorStatus, Severity } from '@proctoring/contracts';
import type { ContributionDict, RiskLevel, RiskProfile } from '@proctoring/risk-engine';
import { selectBackend, type AiBackend, type BackendSelection } from './backend';
import { AdaptiveFpsController } from './fps';
import { FrameLoop } from './frame-loop';
import { SensorAggregator } from './sensor-status';
import { BrowserGuard } from './browser-guard';
import { Emitter } from './util/emitter';
import { createClock, toIso, type Clock } from './util/clock';
import { clamp01 } from './util/math';
import { startAudioCapture, type AudioCaptureHandle } from './audio/capture';
import type { DetectorEmission } from './detectors/types';
import {
  FacePresenceDetector,
  MultipleFacesDetector,
  HeadPoseDetector,
  GazeProxyDetector,
  ObjectDetectorTemporal,
  VoiceActivityDetector,
  MultipleSpeakersDetector,
  SceneQualityDetector,
  IdentityDriftDetector,
} from './detectors';
import { EventQueue } from './events/queue';
import { emissionToEvent, resolveSeverity } from './events/factory';
import { EvidenceRecorder, type EvidenceClip } from './evidence/clip';
import { createChunkStore } from './evidence/store';
import { LocalRiskTracker, resolveRiskProfile, type LocalRiskResult } from './risk/local-risk';
import { WorkerPool, type TaskClient } from './workers/pool';
import type { EmbedderResult, FrameSource, TaskKind, TaskState, VisionResult, ObjectsResult, TaskInitConfig } from './workers/protocol';
import { ModelUnavailableError } from './workers/protocol';
import { LivenessChallenge, isChallengeKind, type ChallengeKind, type LivenessOutcome } from './liveness';
import { IdentityReference, verifyEmbedding } from './identity';
import type { FaceBox } from './vision/quality';
import {
  resolveDetectors,
  resolveThresholds,
  resolveBackendPreference,
  resolveModelVersions,
  type DetectorKey,
  type EngineConfig,
  type ResolvedThresholds,
} from './config';

export const CLIENT_AI_VERSION = '0.1.0';

export interface RiskUpdate {
  score: number;
  level: RiskLevel;
  rawScore: number;
  technicalScore: number;
  evidenceTrigger: boolean;
  triggerReasons: string[];
  topFactors: ContributionDict[];
  profileVersion: string;
  ruleVersion: string;
}

export interface BackendInfo {
  backend: AiBackend | 'off';
  fallback: boolean;
  reason: string;
  tasks: Record<TaskKind, TaskState>;
}

export interface EngineError {
  scope: string;
  message: string;
  error?: unknown;
  fatal: boolean;
}

export interface CalibrationInfo {
  detector: 'head_pose' | 'gaze_proxy';
  baseline: Record<string, number>;
}

export type IdentityCheckKind = 'face_verify' | 'liveness_passive' | 'liveness_active';

export interface IdentityCheckOptions {
  referenceImage?: Blob | ImageBitmap;
  challenge?: { kind: string; timeout_s?: number };
  timeoutMs?: number;
}

export interface IdentityCheckResult {
  result: 'passed' | 'failed' | 'retry';
  confidence: number;
  quality_score: number;
  model_version: string | null;
  challenge: { kind: string } | null;
  reason: string | null;
  similarity?: number;
  timestamp: string;
}

export interface EngineEvents extends Record<string, unknown> {
  event: ClientProctoringEvent;
  sensor: Partial<SensorStatus>;
  risk: RiskUpdate;
  evidence: EvidenceClip;
  backend: BackendInfo;
  error: EngineError;
  calibration: CalibrationInfo;
}

export interface EngineStreams {
  video?: MediaStream;
  audio?: MediaStream;
  screen?: MediaStream;
}

export type DetectorRuntimeState = 'enabled' | 'disabled' | 'unavailable' | 'no_stream';

export interface EngineStatus {
  running: boolean;
  version: string;
  backend: AiBackend | 'off';
  fallback: boolean;
  fps: number;
  targetFps: number;
  tasks: Record<TaskKind, TaskState>;
  detectors: Record<DetectorKey, DetectorRuntimeState>;
  sensors: SensorStatus;
  risk: LocalRiskResult | null;
  queue: { pending: number; lastSeq: number; ackedSeq: number };
  evidence: { kinds: string[]; pending: boolean };
  calibration: { headPose: boolean; gaze: boolean };
  modelVersions: Record<string, string>;
  profileVersion: string;
  ruleVersion: string;
  identityReference: boolean;
  guard: Record<string, boolean>;
}

interface Detectors {
  facePresence: FacePresenceDetector | null;
  multipleFaces: MultipleFacesDetector | null;
  headPose: HeadPoseDetector | null;
  gaze: GazeProxyDetector | null;
  objects: ObjectDetectorTemporal | null;
  vad: VoiceActivityDetector | null;
  speakers: MultipleSpeakersDetector | null;
  scene: SceneQualityDetector | null;
  drift: IdentityDriftDetector | null;
}

interface ActiveChallenge {
  challenge: LivenessChallenge;
  resolve: (outcome: LivenessOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface FrameWaiter {
  predicate: (r: VisionResult) => boolean;
  resolve: (r: VisionResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

const VISION_DETECTORS: DetectorKey[] = ['face_presence', 'multiple_faces', 'head_pose', 'gaze_proxy', 'scene_quality', 'identity_drift'];

export class ProctoringEngine {
  readonly config: EngineConfig;
  readonly clock: Clock;
  private readonly emitter = new Emitter<EngineEvents>();
  private readonly sensors: SensorAggregator;
  private readonly queue: EventQueue;
  private readonly localRisk: LocalRiskTracker;
  private readonly guard: BrowserGuard;
  private readonly fpsController: AdaptiveFpsController;
  private detectorsEnabled: Record<DetectorKey, boolean>;
  private thresholds: ResolvedThresholds;
  private readonly modelVersions: Record<string, string>;
  private det: Detectors;
  private pool: WorkerPool | null = null;
  private loop: FrameLoop | null = null;
  private evidence: EvidenceRecorder | null = null;
  private audio: AudioCaptureHandle | null = null;
  private video: HTMLVideoElement | null = null;
  private streams: EngineStreams = {};
  private running = false;
  private starting: Promise<void> | null = null;
  private backendSel: BackendSelection | null = null;
  private housekeeping: ReturnType<typeof setInterval> | null = null;
  private driftTimer: ReturnType<typeof setTimeout> | null = null;
  private frameIndex = 0;
  private lastVision: VisionResult | null = null;
  private challenge: ActiveChallenge | null = null;
  private waiters: FrameWaiter[] = [];
  private readonly identityRef = new IdentityReference();
  private errorCount = 0;
  private lastErrorAt = 0;

  constructor(config: EngineConfig) {
    this.config = config;
    this.clock = createClock(config.clockOffsetMs ?? 0);
    this.detectorsEnabled = resolveDetectors(config.detectors);
    this.thresholds = resolveThresholds(config.thresholds);
    this.modelVersions = resolveModelVersions(config.modelVersions);
    this.fpsController = new AdaptiveFpsController({ minFps: config.inference?.minFps ?? 2, maxFps: config.inference?.maxFps ?? 10 });
    this.sensors = new SensorAggregator({ emit: (s) => this.emitter.emit('sensor', s), now: () => this.clock.monoMs() });
    this.queue = new EventQueue({ sessionId: config.sessionId, persist: config.persistEvents, initialSeq: config.initialSeq });
    this.localRisk = new LocalRiskTracker(resolveRiskProfile(config.riskProfile, config.disabledSignals));
    this.guard = new BrowserGuard({
      emit: (e) => this.onEmission(e),
      now: () => this.clock.nowMs(),
      onSensor: (p) => this.sensors.update(p),
      blockCopyPaste: config.blockCopyPaste ?? false,
      requireFullscreen: config.requireFullscreen ?? false,
      document: config.document,
      window: config.window,
    });
    this.det = this.buildDetectors();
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

  get profile(): RiskProfile {
    return this.localRisk.profile;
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

    // 1. backend
    try {
      this.backendSel = await selectBackend(resolveBackendPreference(this.config.inference?.backendPreference));
    } catch (e) {
      this.reportError('backend', e, false);
      this.backendSel = null;
    }
    this.emitBackend();

    // 2. worker pool + модели (параллельно; недоступная модель не останавливает старт)
    this.pool = new WorkerPool({ preferWorker: this.config.preferWorker, factories: this.config.workerFactories, inlineTasks: this.config.inlineTasks });
    const inits: Promise<unknown>[] = [];
    if (this.hasVideoSource()) {
      if (this.needsVision()) inits.push(this.ensureTask('vision'));
      if (this.detectorsEnabled.phone_object) inits.push(this.ensureTask('objects'));
      if (this.detectorsEnabled.identity_drift) inits.push(this.ensureTask('embedder'));
    }
    await Promise.all(inits);
    if (!this.running) return;
    this.emitBackend();

    // 3. browser guard + сенсоры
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

    // 4. видео + цикл кадров
    if (this.hasVideoSource()) {
      await this.setupVideo(streams.video ?? null);
      this.loop = new FrameLoop({
        controller: this.fpsController,
        video: this.video,
        now: () => this.clock.monoMs(),
        onFrame: () => this.processFrame(),
        onError: (e) => this.reportError('frame', e, false),
      });
      this.loop.start();
    }

    // 5. аудио
    if (streams.audio && (this.detectorsEnabled.voice_activity || this.detectorsEnabled.multiple_speakers)) {
      try {
        this.audio = await startAudioCapture(streams.audio, (samples, sampleRate) => this.onAudioFrame(samples, sampleRate));
      } catch (e) {
        this.reportError('audio', e, false);
      }
    }

    // 6. evidence ring buffer
    await this.setupEvidence(streams);

    // 7. housekeeping 1 Гц: таймауты детекторов, risk, ring buffer, сенсоры
    this.housekeeping = setInterval(() => void this.tick(), 1000);
    this.scheduleDrift();
    this.sensors.force();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    const now = this.clock.nowMs();
    if (this.housekeeping) clearInterval(this.housekeeping);
    this.housekeeping = null;
    if (this.driftTimer) clearTimeout(this.driftTimer);
    this.driftTimer = null;
    this.loop?.stop();
    this.loop = null;
    this.audio?.stop();
    this.audio = null;
    this.rejectChallenge('engine_stopped');
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(null);
    }
    this.waiters = [];
    this.guard.stop();
    this.closeDetectors(now);
    this.evaluateRisk(now);
    if (this.evidence) {
      await this.evidence.stop().catch((e) => this.reportError('evidence', e, false));
      this.evidence = null;
    }
    this.pool?.dispose();
    this.pool = null;
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
      } catch {
        /* ignore */
      }
      this.video = null;
    }
    this.identityRef.clear();
    this.sensors.update({ ai_backend: 'off', ai_fps: 0 });
    this.sensors.force();
    this.sensors.dispose();
  }

  /** Явный запрос evidence (проктор/приложение). */
  requestEvidence(reason: string): void {
    this.localRisk.requestEvidence(reason);
    this.evaluateRisk(this.clock.nowMs());
  }

  attachScreen(stream: MediaStream): void {
    this.streams.screen = stream;
    this.guard.attachScreen(stream);
    if (this.evidence && this.config.evidence?.screenClips) void this.evidence.attach('screen_clip', stream).catch((e) => this.reportError('evidence', e, false));
  }

  detachScreen(): void {
    this.streams.screen = undefined;
    this.guard.detachScreen();
    void this.evidence?.detach('screen_clip').catch(() => undefined);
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
    const now = this.clock.nowMs();
    this.closeDetectors(now);
    this.det = this.buildDetectors();
    if (this.running && this.hasVideoSource()) {
      if (this.needsVision()) void this.ensureTask('vision');
      if (this.detectorsEnabled.phone_object) void this.ensureTask('objects');
    }
  }

  setProfile(profile: Record<string, unknown>): void {
    this.localRisk.setProfile(resolveRiskProfile(profile, this.config.disabledSignals));
  }

  getStatus(): EngineStatus {
    const tasks = this.pool?.states() ?? { vision: 'idle', objects: 'idle', embedder: 'idle' };
    const detectors = {} as Record<DetectorKey, DetectorRuntimeState>;
    for (const key of Object.keys(this.detectorsEnabled) as DetectorKey[]) detectors[key] = this.detectorState(key, tasks);
    return {
      running: this.running,
      version: CLIENT_AI_VERSION,
      backend: this.effectiveBackend(),
      fallback: this.effectiveFallback(),
      fps: this.loop?.measuredFps ?? 0,
      targetFps: this.fpsController.fps,
      tasks,
      detectors,
      sensors: this.sensors.current,
      risk: this.localRisk.lastResult,
      queue: { pending: this.queue.size, lastSeq: this.queue.lastSeq, ackedSeq: this.queue.ackedSeq },
      evidence: { kinds: this.evidence?.kinds ?? [], pending: this.evidence?.hasPending ?? false },
      calibration: { headPose: this.det.headPose?.calibrated ?? false, gaze: this.det.gaze?.calibrated ?? false },
      modelVersions: { ...this.modelVersions },
      profileVersion: this.localRisk.profile.version,
      ruleVersion: this.localRisk.profile.ruleVersion,
      identityReference: this.identityRef.has,
      guard: { ...this.guard.state },
    };
  }

  async runIdentityCheck(kind: IdentityCheckKind, opts: IdentityCheckOptions = {}): Promise<IdentityCheckResult> {
    const base = { confidence: 0, quality_score: 0, model_version: null, challenge: null, timestamp: toIso(this.clock.nowMs()) };
    if (!this.running || !this.hasVideoSource()) return { ...base, result: 'retry', reason: 'no_video' };
    if (kind === 'face_verify') return this.faceVerify(opts);
    const challengeKind: ChallengeKind = kind === 'liveness_active' ? (isChallengeKind(opts.challenge?.kind) ? opts.challenge!.kind : 'blink') : 'passive';
    if (!this.pool?.vision.ready) return { ...base, result: 'retry', reason: 'model_unavailable', challenge: { kind: challengeKind } };
    const timeoutMs = opts.timeoutMs ?? (opts.challenge?.timeout_s ? opts.challenge.timeout_s * 1000 : undefined);
    const outcome = await this.runLiveness(challengeKind, timeoutMs);
    return {
      result: outcome.status === 'pending' ? 'retry' : outcome.status,
      confidence: outcome.confidence,
      quality_score: outcome.quality,
      model_version: this.modelVersions.face_landmarker ?? null,
      challenge: { kind: challengeKind },
      reason: outcome.reason,
      timestamp: toIso(this.clock.nowMs()),
    };
  }

  /** Удалить эталонный эмбеддинг из памяти (например, по требованию privacy). */
  clearIdentityReference(): void {
    this.identityRef.clear();
  }

  // ------------------------------------------------------------ frames

  private async processFrame(): Promise<void> {
    if (!this.running || !this.pool) return;
    const source = this.currentFrameSource();
    if (!source) return;
    const now = this.clock.nowMs();
    const mono = this.clock.monoMs();
    this.frameIndex++;
    const runs: Promise<void>[] = [];
    if (this.pool.vision.ready && !this.pool.vision.busy && this.needsVision()) runs.push(this.runTask(this.pool.vision, source, mono, (r) => this.handleVision(r as VisionResult, now)));
    const nth = Math.max(1, this.config.objectsEveryNthFrame ?? 2);
    if (this.pool.objects.ready && !this.pool.objects.busy && this.det.objects && this.frameIndex % nth === 0) {
      runs.push(this.runTask(this.pool.objects, source, mono, (r) => this.handleObjects(r as ObjectsResult, now)));
    }
    await Promise.all(runs);
  }

  private async runTask(client: TaskClient, source: { frame: FrameSource; width: number; height: number; owned: boolean }, mono: number, handle: (r: unknown) => void): Promise<void> {
    let frame = source.frame;
    let transfer: Transferable[] = [];
    if (client.mode === 'worker') {
      const bitmap = await this.toBitmap(source);
      if (!bitmap) return;
      frame = bitmap;
      transfer = [bitmap];
    }
    try {
      const result = await client.run({ frame, timestampMs: mono, width: source.width, height: source.height }, transfer);
      handle(result);
    } catch (e) {
      if (e instanceof ModelUnavailableError) {
        this.reportError(client.kind, e, true);
        this.emitBackend();
      } else this.reportError(client.kind, e, false);
    }
  }

  private currentFrameSource(): { frame: FrameSource; width: number; height: number; owned: boolean } | null {
    if (this.config.frameProvider) {
      const f = this.config.frameProvider();
      return f ? { ...f, owned: false } : null;
    }
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
    return { frame: v, width: v.videoWidth, height: v.videoHeight, owned: true };
  }

  private async toBitmap(source: { frame: FrameSource; width: number; height: number }): Promise<ImageBitmap | null> {
    if (typeof createImageBitmap !== 'function') return null;
    try {
      return await createImageBitmap(source.frame as ImageBitmapSource);
    } catch (e) {
      this.reportError('frame', e, false);
      return null;
    }
  }

  private handleVision(result: VisionResult, now: number): void {
    this.lastVision = result;
    const faces = result.faces;
    const q = result.quality.score;
    this.det.facePresence?.update({ faces: faces.length, quality: q }, now);
    this.det.multipleFaces?.update({ faceScores: faces.map((f) => f.score), quality: q }, now);
    const primary = faces[0] ?? null;
    this.det.headPose?.update({ pose: primary?.pose ?? null, quality: q }, now);
    this.det.gaze?.update({ gaze: primary?.gaze ?? null, quality: q, headAway: (this.det.headPose?.deviation ?? 0) >= 1 }, now);
    this.det.scene?.update(result.quality, this.loop?.measuredFps ?? 0, now);
    this.sensors.update({ quality: { lighting: result.quality.lighting, blur: result.quality.blur, fps: this.loop?.measuredFps ?? 0 } });
    if (this.challenge) {
      const outcome = this.challenge.challenge.observe({ faces: faces.length, blink: primary?.blink ?? null, pose: primary?.pose ?? null, quality: q }, now);
      if (outcome.status !== 'pending') this.settleChallenge(outcome);
    }
    if (this.waiters.length > 0) {
      const rest: FrameWaiter[] = [];
      for (const w of this.waiters) {
        if (w.predicate(result)) {
          clearTimeout(w.timer);
          w.resolve(result);
        } else rest.push(w);
      }
      this.waiters = rest;
    }
  }

  private handleObjects(result: ObjectsResult, now: number): void {
    this.det.objects?.update(result.detections, this.lastVision?.quality.score ?? 0.75, now);
  }

  private onAudioFrame(samples: Float32Array, sampleRate: number): void {
    if (!this.running) return;
    this.det.vad?.processFrame(samples, sampleRate, this.clock.nowMs());
  }

  // ------------------------------------------------------------ events / risk / evidence

  private onEmission(emission: DetectorEmission): void {
    if (!this.running && emission.phase === 'open') return;
    const severity: Severity = resolveSeverity(emission.eventType, emission.severity);
    if (emission.phase === 'open') {
      this.localRisk.track({ emission, clientEventId: emission.episodeId, severity });
      if (severity === 'high') this.evaluateRisk(this.clock.nowMs());
      return;
    }
    const event = emissionToEvent(emission, { modelVersions: this.modelVersions });
    const queued = this.queue.push(event);
    if (!queued) return;
    this.localRisk.track({ emission, clientEventId: queued.client_event_id, severity: queued.severity });
    this.evidence?.attachEventId(queued.client_event_id);
    this.emitter.emit('event', queued);
    if (queued.severity === 'high') this.evaluateRisk(this.clock.nowMs());
  }

  private evaluateRisk(now: number): LocalRiskResult {
    const r = this.localRisk.evaluate(now);
    this.emitter.emit('risk', {
      score: r.score,
      level: r.level,
      rawScore: r.rawScore,
      technicalScore: r.technicalScore,
      evidenceTrigger: r.evidenceTrigger,
      triggerReasons: r.triggerReasons,
      topFactors: r.topFactors,
      profileVersion: r.profileVersion,
      ruleVersion: r.ruleVersion,
    });
    if (r.evidenceTrigger && this.evidence) {
      const ids = new Set<string>([...this.localRisk.lastTriggerEventIds, ...this.localRisk.eventIdsInWindow()]);
      this.evidence.trigger(r.triggerReasons.join(','), now, [...ids]);
    }
    return r;
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    const now = this.clock.nowMs();
    this.tickDetectors(now);
    this.guard.tick(now);
    this.evaluateRisk(now);
    this.sensors.update({ ai_fps: this.loop?.measuredFps ?? 0, ai_backend: this.effectiveBackend(), ai_fallback: this.effectiveFallback() });
    if (this.evidence) await this.evidence.tick(now).catch((e) => this.reportError('evidence', e, false));
  }

  private async setupEvidence(streams: EngineStreams): Promise<void> {
    const cfg = this.config.evidence ?? { preSeconds: 8, postSeconds: 8, screenClips: true, audio: true };
    if (!streams.video && !streams.audio) return;
    if (typeof MediaStream === 'undefined' || typeof (globalThis as { MediaRecorder?: unknown }).MediaRecorder === 'undefined') {
      this.reportError('evidence', new Error('MediaRecorder недоступен — evidence отключён'), false);
      return;
    }
    const recorder = new EvidenceRecorder({
      preSeconds: cfg.preSeconds,
      postSeconds: cfg.postSeconds,
      clock: this.clock,
      emit: (clip) => this.emitter.emit('evidence', clip),
      onError: (e) => this.reportError('evidence', e, false),
      storeFactory: (scope) => createChunkStore(scope),
      scopePrefix: this.config.sessionId,
    });
    this.evidence = recorder;
    try {
      if (streams.video) {
        const tracks: MediaStreamTrack[] = [...streams.video.getVideoTracks()];
        if (cfg.audio && streams.audio) tracks.push(...streams.audio.getAudioTracks());
        await recorder.attach('evidence_video', new MediaStream(tracks));
      } else if (streams.audio && cfg.audio) {
        await recorder.attach('evidence_audio', streams.audio);
      }
      if (cfg.screenClips && streams.screen) await recorder.attach('screen_clip', streams.screen);
    } catch (e) {
      this.reportError('evidence', e, false);
    }
  }

  // ------------------------------------------------------------ identity / liveness

  private runLiveness(kind: ChallengeKind, timeoutMs?: number): Promise<LivenessOutcome> {
    this.rejectChallenge('superseded');
    const challenge = new LivenessChallenge({ kind, timeoutMs, minQuality: this.thresholds.identityMinQuality });
    return new Promise<LivenessOutcome>((resolve) => {
      const guardMs = (timeoutMs ?? (kind === 'passive' ? 6000 : 10_000)) + 3000;
      const timer = setTimeout(() => this.settleChallenge({ status: 'retry', challenge: kind, reason: 'no_frames', confidence: 0, quality: 0, progress: 0, elapsedMs: guardMs }), guardMs);
      this.challenge = { challenge, resolve, timer };
    });
  }

  private settleChallenge(outcome: LivenessOutcome): void {
    const c = this.challenge;
    if (!c) return;
    this.challenge = null;
    clearTimeout(c.timer);
    c.resolve(outcome);
  }

  private rejectChallenge(reason: string): void {
    if (this.challenge) this.settleChallenge({ status: 'retry', challenge: this.challenge.challenge.kind, reason, confidence: 0, quality: 0, progress: 0, elapsedMs: 0 });
  }

  private async faceVerify(opts: IdentityCheckOptions): Promise<IdentityCheckResult> {
    const ts = (): string => toIso(this.clock.nowMs());
    const modelVersion = this.modelVersions.face_embedder ?? null;
    const retry = (reason: string, quality = 0): IdentityCheckResult => ({ result: 'retry', confidence: 0, quality_score: quality, model_version: modelVersion, challenge: null, reason, timestamp: ts() });
    await this.ensureTask('vision');
    const embedderInfo = await this.ensureTask('embedder');
    if (!embedderInfo || !this.pool?.vision.ready) return retry('model_unavailable');
    let reference = this.identityRef.get();
    if (opts.referenceImage) {
      const ref = await this.embedImage(opts.referenceImage);
      if (!ref.embedding) return retry(ref.reason ?? 'reference_unusable', ref.quality);
      reference = ref.embedding;
      if (this.config.keepReferenceEmbedding ?? true) this.identityRef.set(ref.embedding, modelVersion, this.clock.nowMs());
    }
    if (!reference) return retry('no_reference');
    const current = await this.captureEmbedding(opts.timeoutMs ?? 6000);
    if (!current.embedding) return retry(current.reason ?? 'no_face', current.quality);
    const v = verifyEmbedding({ reference, current: current.embedding, threshold: this.thresholds.identityThreshold, quality: current.quality, minQuality: this.thresholds.identityMinQuality, calibration: this.pool.embedder.info?.calibration ?? null });
    return { result: v.result, confidence: v.confidence, quality_score: v.quality_score, model_version: modelVersion, challenge: null, reason: v.reason, similarity: Math.round(v.similarity * 1000) / 1000, timestamp: ts() };
  }

  /** Эмбеддинг лица на эталонном изображении (Blob/ImageBitmap): лицо ищется FaceLandmarker'ом. */
  private async embedImage(image: Blob | ImageBitmap): Promise<{ embedding: Float32Array | null; quality: number; reason?: string }> {
    if (!this.pool) return { embedding: null, quality: 0, reason: 'not_started' };
    let bitmap: ImageBitmap;
    try {
      bitmap = image instanceof Blob ? await createImageBitmap(image) : image;
    } catch {
      return { embedding: null, quality: 0, reason: 'reference_unreadable' };
    }
    const size = { width: bitmap.width, height: bitmap.height };
    try {
      const visionFrame = this.pool.vision.mode === 'worker' ? await createImageBitmap(bitmap) : bitmap;
      const vision = (await this.pool.vision.run({ frame: visionFrame, timestampMs: this.clock.monoMs(), ...size }, this.pool.vision.mode === 'worker' ? [visionFrame] : [])) as VisionResult;
      if (vision.faces.length !== 1) return { embedding: null, quality: vision.quality.score, reason: vision.faces.length === 0 ? 'reference_no_face' : 'reference_multiple_faces' };
      const embFrame = this.pool.embedder.mode === 'worker' ? await createImageBitmap(bitmap) : bitmap;
      const emb = (await this.pool.embedder.run({ frame: embFrame, timestampMs: this.clock.monoMs(), ...size, faceBox: vision.faces[0].box, keypoints: vision.faces[0].keypoints }, this.pool.embedder.mode === 'worker' ? [embFrame] : [])) as EmbedderResult;
      // без выравнивания эмбеддинг ненадёжен (на LFW EER 14% против 1%): не сверяем, а просим повторить
      if (!emb.aligned) return { embedding: null, quality: vision.quality.score, reason: 'reference_not_aligned' };
      return { embedding: emb.embedding, quality: vision.quality.score };
    } catch (e) {
      this.reportError('identity', e, e instanceof ModelUnavailableError);
      return { embedding: null, quality: 0, reason: 'model_error' };
    } finally {
      if (image instanceof Blob) bitmap.close();
    }
  }

  /** Ждёт кадр с ровно одним лицом и приемлемым качеством, затем считает эмбеддинг текущего кадра. */
  private async captureEmbedding(timeoutMs: number): Promise<{ embedding: Float32Array | null; quality: number; reason?: string; faceBox?: FaceBox }> {
    const minQ = this.thresholds.identityMinQuality;
    let lastSeen: VisionResult | null = null;
    const vision = await this.waitForFrame((r) => {
      lastSeen = r;
      return r.faces.length === 1 && r.quality.score >= minQ;
    }, timeoutMs);
    if (!vision) {
      const seen = lastSeen as VisionResult | null;
      const reason = !seen ? 'no_frames' : seen.faces.length === 0 ? 'no_face' : seen.faces.length > 1 ? 'multiple_faces' : 'low_quality';
      return { embedding: null, quality: seen?.quality.score ?? 0, reason };
    }
    const source = this.currentFrameSource();
    if (!source || !this.pool?.embedder.ready) return { embedding: null, quality: vision.quality.score, reason: 'model_unavailable' };
    let frame = source.frame;
    let transfer: Transferable[] = [];
    if (this.pool.embedder.mode === 'worker') {
      const bitmap = await this.toBitmap(source);
      if (!bitmap) return { embedding: null, quality: vision.quality.score, reason: 'frame_unavailable' };
      frame = bitmap;
      transfer = [bitmap];
    }
    try {
      const emb = (await this.pool.embedder.run({ frame, timestampMs: this.clock.monoMs(), width: source.width, height: source.height, faceBox: vision.faces[0].box, keypoints: vision.faces[0].keypoints }, transfer)) as EmbedderResult;
      if (!emb.aligned) return { embedding: null, quality: vision.quality.score, reason: 'face_not_aligned' };
      return { embedding: emb.embedding, quality: vision.quality.score, faceBox: vision.faces[0].box };
    } catch (e) {
      this.reportError('identity', e, e instanceof ModelUnavailableError);
      return { embedding: null, quality: vision.quality.score, reason: 'model_error' };
    }
  }

  private waitForFrame(predicate: (r: VisionResult) => boolean, timeoutMs: number): Promise<VisionResult | null> {
    return new Promise((resolve) => {
      const waiter: FrameWaiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private scheduleDrift(): void {
    if (!this.detectorsEnabled.identity_drift || !this.det.drift) return;
    const minutes = this.thresholds.identityPeriodicMinutes;
    if (!(minutes > 0)) return;
    const run = async (delayMs: number): Promise<void> => {
      if (this.driftTimer) clearTimeout(this.driftTimer);
      this.driftTimer = setTimeout(async () => {
        this.driftTimer = null;
        if (!this.running) return;
        const outcome = await this.driftCheck();
        // mismatch/retry — повторная проверка через 30 с (подтверждение), иначе — следующий период.
        await run(outcome === 'mismatch' || outcome === 'retry' ? 30_000 : minutes * 60_000);
      }, delayMs);
    };
    void run(minutes * 60_000);
  }

  private async driftCheck(): Promise<'match' | 'mismatch' | 'retry' | 'event' | 'skipped'> {
    const reference = this.identityRef.get();
    if (!reference || !this.det.drift || !this.pool?.embedder.ready) return 'skipped';
    const current = await this.captureEmbedding(8000);
    const now = this.clock.nowMs();
    if (!current.embedding) return this.det.drift.observe({ similarity: 0, quality: 0, threshold: this.thresholds.identityThreshold, modelVersion: this.modelVersions.face_embedder }, now);
    const calibration = this.pool.embedder.info?.calibration ?? null;
    const v = verifyEmbedding({ reference, current: current.embedding, threshold: this.thresholds.identityThreshold, quality: current.quality, minQuality: this.thresholds.identityMinQuality, calibration });
    return this.det.drift.observe({ similarity: v.similarity, score: calibration ? v.confidence : undefined, quality: current.quality, threshold: this.thresholds.identityThreshold, modelVersion: this.modelVersions.face_embedder }, now);
  }

  // ------------------------------------------------------------ setup helpers

  private async ensureTask(kind: TaskKind): Promise<boolean> {
    if (!this.pool) return false;
    const client = this.pool.client(kind);
    if (client.state === 'ready') return true;
    if (client.state !== 'idle') return false;
    const backend = this.backendSel?.backend ?? 'cpu';
    const modelCode = kind === 'vision' ? 'face_landmarker' : kind === 'objects' ? 'object_detector' : 'face_embedder';
    const config: TaskInitConfig = {
      kind,
      modelsBaseUrl: this.config.modelsBaseUrl,
      modelVersion: this.modelVersions[modelCode],
      backend,
      wasmBaseUrl: this.config.wasmBaseUrl,
      numThreads: this.backendSel?.capabilities.wasmThreads ? Math.min(4, this.backendSel.capabilities.hardwareConcurrency) : 1,
    };
    const info = await client.init(config);
    if (!info) this.reportError(kind, new Error(client.lastError ?? `${kind}: unavailable`), true);
    return info !== null;
  }

  private async setupVideo(stream: MediaStream | null): Promise<void> {
    if (this.config.frameProvider || !stream) return;
    const doc = this.config.document === undefined ? (typeof document !== 'undefined' ? document : null) : this.config.document;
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

  private buildDetectors(): Detectors {
    const t = this.thresholds;
    const d = this.detectorsEnabled;
    const emit = (e: DetectorEmission): void => this.onEmission(e);
    const speakers = d.multiple_speakers ? new MultipleSpeakersDetector({ confirmSeconds: t.multipleSpeakersSeconds, emit }) : null;
    const vad =
      d.voice_activity || d.multiple_speakers
        ? new VoiceActivityDetector({
            minSpeechSeconds: t.voiceActivitySeconds,
            emit: d.voice_activity ? emit : () => undefined,
            onFrame: speakers ? (f, speech, now) => speakers.observe(f, speech, now) : undefined,
          })
        : null;
    return {
      facePresence: d.face_presence ? new FacePresenceDetector({ missingSeconds: t.faceMissingSeconds, emit }) : null,
      multipleFaces: d.multiple_faces ? new MultipleFacesDetector({ confirmSeconds: t.multipleFacesSeconds, emit }) : null,
      headPose: d.head_pose
        ? new HeadPoseDetector({
            awaySeconds: t.headAwaySeconds,
            yawThresholdDeg: t.headYawDeg,
            pitchThresholdDeg: t.headPitchDeg,
            calibrationSeconds: t.calibrationSeconds,
            emit,
            onCalibrated: (b) => this.emitter.emit('calibration', { detector: 'head_pose', baseline: { yaw: b.yaw, pitch: b.pitch, samples: b.samples } }),
          })
        : null,
      gaze: d.gaze_proxy
        ? new GazeProxyDetector({
            awaySeconds: t.gazeAwaySeconds,
            offsetThreshold: t.gazeOffset,
            calibrationSeconds: t.calibrationSeconds,
            emit,
            onCalibrated: (b) => this.emitter.emit('calibration', { detector: 'gaze_proxy', baseline: { x: b.x, y: b.y, samples: b.samples } }),
          })
        : null,
      objects: d.phone_object ? new ObjectDetectorTemporal({ confirmSeconds: t.phoneConfirmationSeconds, confirmFrames: t.objectConfirmFrames, minScore: t.objectMinScore, emit }) : null,
      vad,
      speakers,
      scene: d.scene_quality ? new SceneQualityDetector({ emit, lowSeconds: t.sceneQualitySeconds, scoreThreshold: t.sceneQualityScore, minFps: Math.max(1, (this.config.inference?.minFps ?? 2) * 0.75) }) : null,
      drift: d.identity_drift ? new IdentityDriftDetector({ emit, minQuality: t.identityMinQuality }) : null,
    };
  }

  private tickDetectors(now: number): void {
    this.det.facePresence?.tick(now);
    this.det.multipleFaces?.tick(now);
    this.det.headPose?.tick(now);
    this.det.gaze?.tick(now);
    this.det.objects?.tick(now);
    this.det.vad?.tick(now);
    this.det.speakers?.tick(now);
    this.det.scene?.tick(now);
  }

  private closeDetectors(now: number): void {
    this.det.facePresence?.close(now);
    this.det.multipleFaces?.close(now);
    this.det.headPose?.close(now);
    this.det.gaze?.close(now);
    this.det.objects?.close(now);
    this.det.vad?.close(now);
    this.det.speakers?.close(now);
    this.det.scene?.close(now);
  }

  private needsVision(): boolean {
    return VISION_DETECTORS.some((k) => this.detectorsEnabled[k]);
  }

  private hasVideoSource(): boolean {
    return !!this.streams.video || !!this.config.frameProvider;
  }

  private detectorState(key: DetectorKey, tasks: Record<TaskKind, TaskState>): DetectorRuntimeState {
    if (!this.detectorsEnabled[key]) return 'disabled';
    if (VISION_DETECTORS.includes(key)) {
      if (!this.hasVideoSource()) return 'no_stream';
      if (key === 'identity_drift' && tasks.embedder === 'unavailable') return 'unavailable';
      return tasks.vision === 'unavailable' ? 'unavailable' : 'enabled';
    }
    if (key === 'phone_object') return !this.hasVideoSource() ? 'no_stream' : tasks.objects === 'unavailable' ? 'unavailable' : 'enabled';
    if (key === 'voice_activity' || key === 'multiple_speakers') return this.streams.audio ? 'enabled' : 'no_stream';
    return 'enabled';
  }

  private effectiveBackend(): AiBackend | 'off' {
    if (!this.running || !this.backendSel) return 'off';
    const anyReady = this.pool ? this.pool.clients.some((c) => c.state === 'ready' || c.state === 'loading') : false;
    return anyReady ? this.backendSel.backend : 'off';
  }

  private effectiveFallback(): boolean {
    if (!this.backendSel) return true;
    const unavailable = this.pool ? this.pool.clients.some((c) => c.state === 'unavailable') : false;
    return this.backendSel.fallback || unavailable || this.effectiveBackend() === 'off';
  }

  private emitBackend(): void {
    const info: BackendInfo = {
      backend: this.effectiveBackend(),
      fallback: this.effectiveFallback(),
      reason: this.backendSel?.reason ?? 'backend probe failed',
      tasks: this.pool?.states() ?? { vision: 'idle', objects: 'idle', embedder: 'idle' },
    };
    this.sensors.update({ ai_backend: info.backend, ai_fallback: info.fallback });
    this.emitter.emit('backend', info);
  }

  private reportError(scope: string, error: unknown, fatal: boolean, detail?: string): void {
    // Троттлинг шумных ошибок (кадры): не более 1 в секунду на scope после первых 20.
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
