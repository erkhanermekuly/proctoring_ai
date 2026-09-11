/**
 * Цикл AI-прокторинга — порт OpenProctorAI 1:1 (StudentDashboard.tsx, exam check loop, ADR-022).
 *
 * Раз в секунду (без наложения проверок):
 *   1. раз в 2 с — предметы (COCO-SSD 4 прохода, с видео; пусто — со снимка), окно наблюдений 6.5 с;
 *      сработало правило → нарушение, предупреждение 5.5 с, приоритет телефона 8 с;
 *   2. снимок → сверка лица → несколько лиц (предупреждение 3.5 с);
 *   3. лицо не подтверждено: первые 5 с — grace; телефон виден ≤ 8 с назад → нарушение «телефон»;
 *      действует приоритет телефона → пропуск; иначе face_missing / face_substitution (дебаунс 10 с);
 *   4. отведение взгляда → нарушение (предупреждение 2.5 с);
 *   5. всё чисто и удержание истекло → предупреждение снимается.
 * Детекторы политики (accommodations, ТЗ §27) выключают соответствующие ветки.
 */
import { buildPhoneRules, MSG_UNKNOWN_OBJECT, OBJECT_TYPE_MAP, PhoneEvidenceWindow, type PhoneRule, type ScoredClass } from './objects';
import { deriveRuntimeSensitivityThresholds, type RuntimeSensitivityThresholds, type SensitivityConfig } from './sensitivity';
import { WARNING_MESSAGES, type OpViolationType, type Violation, type WarningCode, type WarningState } from './violations';

export type FaceVerifyCode = 'ok' | 'no_face' | 'face_mismatch' | 'verification_failed';

/** Операции над кадром. Реальная реализация — probes.ts (face-api.js + COCO-SSD), в тестах — фейки. */
export interface MonitorProbes<S = unknown> {
  /** null — детектор ещё занят прошлым кадром (медленное устройство): ветка предметов в этой проверке пропускается. */
  objectsFromVideo(minScore: number): Promise<ScoredClass[] | null>;
  objectsFromSnapshot(snapshot: S, minScore: number): Promise<ScoredClass[] | null>;
  /** Снимок камеры (JPEG 0.9, ширина ≤ 960). Ошибка → «Не удалось проверить лицо». */
  snapshot(): Promise<S>;
  verifyFace(snapshot: S): Promise<{ verified: boolean; code: FaceVerifyCode; distance?: number }>;
  multipleFaces(snapshot: S, scoreThreshold: number): Promise<boolean>;
  gazeAway(snapshot: S, headOffsetThreshold: number, eyeOffsetThreshold: number): Promise<{ away: boolean; code: WarningCode; headOffset?: number; eyeOffset?: number }>;
}

export interface MonitorToggles {
  objects: boolean;
  multipleFaces: boolean;
  faceMissing: boolean;
  faceSubstitution: boolean;
  gaze: boolean;
}

export interface OpenProctorMonitorOptions<S = unknown> {
  probes: MonitorProbes<S>;
  sensitivity: SensitivityConfig;
  toggles: MonitorToggles;
  now: () => number;
  onViolation: (v: Violation) => void;
  onWarning: (w: WarningState) => void;
  onError?: (scope: string, error: unknown) => void;
  intervalMs?: number;
}

export const CHECK_INTERVAL_MS = 1000;
export const OBJECT_CHECK_INTERVAL_MS = 2000;
export const START_GRACE_MS = 5000;
export const FACE_VIOLATION_DEBOUNCE_MS = 10000;
export const RECENT_PHONE_MS = 8000;

const round2 = (v: number): number => Number(v.toFixed(2));

export class OpenProctorMonitor<S = unknown> {
  private readonly opts: OpenProctorMonitorOptions<S>;
  private thresholds: RuntimeSensitivityThresholds;
  private rules: Record<string, PhoneRule>;
  private toggles: MonitorToggles;
  private readonly phoneWindow = new PhoneEvidenceWindow();
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private inFlight = false;
  private startedAt = 0;
  private lastObjectCheckAt = 0;
  private readonly lastObjectViolationAt: Partial<Record<OpViolationType, number>> = {};
  private lastMultipleFacesAt = 0;
  private lastFaceViolationAt = 0;
  private lastGazeViolationAt = 0;
  private lastTabViolationAt = 0;
  private lastNoiseAt = 0;
  private phonePriorityUntil = 0;
  private lastPhoneLikeSeen: { label: string; score: number; ts: number } | null = null;
  private warning: WarningState = { active: false, code: null, message: null, hints: [], holdUntil: 0 };

  constructor(options: OpenProctorMonitorOptions<S>) {
    this.opts = options;
    this.thresholds = deriveRuntimeSensitivityThresholds(options.sensitivity);
    this.rules = buildPhoneRules(this.thresholds);
    this.toggles = { ...options.toggles };
  }

  get runtimeThresholds(): RuntimeSensitivityThresholds {
    return this.thresholds;
  }

  get warningState(): WarningState {
    return { ...this.warning, hints: [...this.warning.hints] };
  }

  get isActive(): boolean {
    return this.active;
  }

  setToggles(toggles: Partial<MonitorToggles>): void {
    this.toggles = { ...this.toggles, ...toggles };
  }

  /** Старт цикла: проверка сразу и далее раз в секунду; grace 5 с отсчитывается отсюда. */
  start(): void {
    if (this.active) return;
    this.active = true;
    this.startedAt = this.opts.now();
    void this.check();
    this.timer = setInterval(() => void this.check(), this.opts.intervalMs ?? CHECK_INTERVAL_MS);
  }

  stop(): void {
    this.active = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.phoneWindow.reset();
    this.lastPhoneLikeSeen = null;
    this.setWarning(false);
  }

  /**
   * Переключение вкладки / потеря фокуса (reportTabSwitch OpenProctorAI): true — засчитано (вне дебаунса),
   * предупреждение 4.5 с. Само событие (TAB_HIDDEN/WINDOW_BLUR с длительностью) ставит движок по эпизоду guard.
   */
  reportTabSwitch(_reason: 'tab_hidden' | 'window_blur' | 'page_hide'): boolean {
    const now = this.opts.now();
    if (now - this.lastTabViolationAt < this.thresholds.tabSwitchDebounceMs) return false;
    this.lastTabViolationAt = now;
    this.setWarning(true, 'tab_switch', now + 4500);
    return true;
  }

  /** Шум/голос (аудиомонитор, раз в 500 мс): дебаунс audioViolationDebounceMs, предупреждение без удержания. */
  reportNoise(rms: number): boolean {
    const now = this.opts.now();
    if (now - this.lastNoiseAt <= this.thresholds.audioViolationDebounceMs) return false;
    this.lastNoiseAt = now;
    this.setWarning(true, 'noise');
    this.opts.onViolation({ type: 'voice_detected', atMs: now, confidence: 0.7, payload: { rms: Math.round(rms * 10000) / 10000, audio_rms_threshold: this.thresholds.audioRmsThreshold } });
    return true;
  }

  /** Одна проверка цикла (публична для тестов). */
  async check(): Promise<void> {
    if (!this.active || this.inFlight) return;
    this.inFlight = true;
    const p = this.opts.probes;
    const t = this.thresholds;
    try {
      let snapshot: S | null = null;
      const ensureSnapshot = async (): Promise<S> => {
        if (snapshot === null) snapshot = await p.snapshot();
        return snapshot;
      };

      const now = this.opts.now();
      if (this.toggles.objects && now - this.lastObjectCheckAt > OBJECT_CHECK_INTERVAL_MS) {
        this.lastObjectCheckAt = now;
        let detections = await p.objectsFromVideo(t.objectDetectionMinScore).catch(() => [] as ScoredClass[]);
        if (detections !== null && detections.length === 0) detections = await p.objectsFromSnapshot(await ensureSnapshot(), t.objectDetectionMinScore).catch(() => [] as ScoredClass[]);
        // null — воркер COCO-SSD ещё считает прошлый кадр (медленное устройство): предметы — в следующей проверке
        if (detections !== null) {
          this.setHints(detections.slice(0, 3).map((d) => `${d.class} ${Math.round(d.score * 100)}%`));

          const { phoneLike, suspicious } = this.phoneWindow.observe(detections, this.rules, now);
          if (phoneLike.length > 0) this.lastPhoneLikeSeen = { label: phoneLike[0]!.class, score: phoneLike[0]!.score, ts: now };
          if (suspicious.length > 0) {
            const top = suspicious[0]!;
            const type = OBJECT_TYPE_MAP[top.class] ?? 'phone_detected';
            this.setWarning(true, this.rules[top.class]?.code ?? 'unknown_object', this.opts.now() + 5500, this.rules[top.class]?.message ?? MSG_UNKNOWN_OBJECT);
            this.phonePriorityUntil = this.opts.now() + 8000;
            if (now - (this.lastObjectViolationAt[type] ?? 0) > t.objectViolationDebounceMs) {
              this.lastObjectViolationAt[type] = now;
              this.opts.onViolation({ type, atMs: now, confidence: round2(top.score), details: top.class, payload: { observations: top.count } });
            }
            return;
          }
        }
      }

      const faceBranch = this.toggles.multipleFaces || this.toggles.faceMissing || this.toggles.faceSubstitution || this.toggles.gaze;
      if (!faceBranch) {
        this.clearIfIdle();
        return;
      }
      const snap = await ensureSnapshot();
      const result = await p.verifyFace(snap);
      const inGrace = this.opts.now() - this.startedAt < START_GRACE_MS;

      if (this.toggles.multipleFaces && (await p.multipleFaces(snap, t.multipleFaceScoreThreshold))) {
        const at = this.opts.now();
        this.setWarning(true, 'multiple_faces', at + 3500);
        if (at - this.lastMultipleFacesAt > t.multipleFacesViolationDebounceMs) {
          this.lastMultipleFacesAt = at;
          this.opts.onViolation({ type: 'multiple_faces', atMs: at, confidence: 0.95 });
        }
        return;
      }

      if (!result.verified) {
        if (inGrace) return;
        const recent = this.lastPhoneLikeSeen;
        if (this.toggles.objects && recent && this.opts.now() - recent.ts <= RECENT_PHONE_MS) {
          const type = OBJECT_TYPE_MAP[recent.label] ?? 'phone_detected';
          const at = this.opts.now();
          this.setWarning(true, this.rules[recent.label]?.code ?? 'unknown_object', at + 4500, this.rules[recent.label]?.message ?? MSG_UNKNOWN_OBJECT);
          this.phonePriorityUntil = at + 7000;
          if (at - (this.lastObjectViolationAt[type] ?? 0) > t.objectViolationDebounceMs) {
            this.lastObjectViolationAt[type] = at;
            this.opts.onViolation({ type, atMs: at, confidence: round2(recent.score), details: recent.label, payload: { face_lost_after_object: true } });
          }
          return;
        }
        if (this.opts.now() < this.phonePriorityUntil) return;
        const at = this.opts.now();
        const code: WarningCode = result.code === 'ok' ? 'look_at_camera' : result.code;
        this.setWarning(true, code, at + 3000);
        if (at - this.lastFaceViolationAt > FACE_VIOLATION_DEBOUNCE_MS) {
          this.lastFaceViolationAt = at;
          if (result.code === 'face_mismatch' && this.toggles.faceSubstitution) {
            this.opts.onViolation({ type: 'face_substitution', atMs: at, confidence: 0.8, payload: result.distance !== undefined ? { distance: Math.round(result.distance * 1000) / 1000 } : undefined });
          } else if (result.code === 'no_face' && this.toggles.faceMissing) {
            this.opts.onViolation({ type: 'face_missing', atMs: at, confidence: 0.5 });
          }
        }
        return;
      }

      if (this.toggles.gaze) {
        const gaze = await p.gazeAway(snap, t.headOffsetThreshold, t.eyeOffsetThreshold);
        if (gaze.away) {
          const at = this.opts.now();
          this.setWarning(true, gaze.code, at + 2500);
          if (at - this.lastGazeViolationAt > t.gazeViolationDebounceMs) {
            this.lastGazeViolationAt = at;
            const payload = gaze.headOffset !== undefined ? { head_offset: round3(gaze.headOffset), eye_offset: round3(gaze.eyeOffset ?? 0) } : undefined;
            this.opts.onViolation({ type: 'gaze_away', atMs: at, confidence: 0.6, payload });
          }
          return;
        }
      }

      this.clearIfIdle();
    } catch (e) {
      this.opts.onError?.('monitor', e);
      this.setWarning(true, 'face_check_failed', this.opts.now() + 2000);
    } finally {
      this.inFlight = false;
    }
  }

  private clearIfIdle(): void {
    if (this.opts.now() >= Math.max(this.warning.holdUntil, this.phonePriorityUntil)) this.setWarning(false);
  }

  private setWarning(active: boolean, code: WarningCode | null = null, holdUntil?: number, message?: string): void {
    const next: WarningState = active
      ? { active: true, code, message: message ?? (code ? WARNING_MESSAGES[code] : null), hints: this.warning.hints, holdUntil: holdUntil ?? this.warning.holdUntil }
      : { active: false, code: null, message: null, hints: this.warning.hints, holdUntil: this.warning.holdUntil };
    const w = this.warning;
    const changed = w.active !== next.active || w.code !== next.code || w.message !== next.message || w.holdUntil !== next.holdUntil;
    this.warning = next;
    if (changed) this.opts.onWarning(this.warningState);
  }

  private setHints(hints: string[]): void {
    if (hints.length === this.warning.hints.length && hints.every((h, i) => h === this.warning.hints[i])) return;
    this.warning = { ...this.warning, hints };
    this.opts.onWarning(this.warningState);
  }
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
