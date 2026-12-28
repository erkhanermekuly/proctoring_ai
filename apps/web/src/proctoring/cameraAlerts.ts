/**
 * Предупреждения студенту в окне «Ваша камера» по наблюдениям AI-воркера: несколько человек,
 * телефон, книга/бумага, никого нет, камера закрыта/темно; здесь же — посторонний голос. Это
 * подсказка студенту в реальном времени; сами события (MULTIPLE_FACES, PHONE_DETECTED, …)
 * записываются временными детекторами независимо от этого модуля.
 *
 * Гистерезис: предупреждение появляется после короткого подтверждения и держится, пока
 * условие не пропадёт на `clearMs` — надпись не мигает от одиночных кадров.
 */
import { ScreenAttention } from "./screenAttention";
import type { WorkerObservation } from "./aiProtocol";

export type CameraAlert = "identity_mismatch" | "multiple_faces" | "phone" | "book" | "no_face" | "dark" | "look_away" | "outside_voice";

/** Порядок показа: самое серьёзное — первым. */
export const CAMERA_ALERT_ORDER: readonly CameraAlert[] = ["multiple_faces", "identity_mismatch", "outside_voice", "phone", "book", "no_face", "dark", "look_away"];

export interface CameraAlertOptions {
  /** Сколько условие должно держаться, чтобы предупреждение появилось. */
  showMs?: Partial<Record<CameraAlert, number>>;
  /** Сколько условие должно отсутствовать, чтобы предупреждение скрылось. */
  clearMs?: number;
  /** Минимальный score предмета для предупреждения. */
  objectMinConfidence?: number;
  /** Ниже этого качества кадр считается тёмным/закрытым, лица в нём не оцениваются. */
  minQuality?: number;
}

const DEFAULT_SHOW_MS: Record<CameraAlert, number> = {
  identity_mismatch: 0,
  multiple_faces: 0,
  phone: 0,
  book: 0,
  no_face: 1_000,
  dark: 1_500,
  look_away: 0,
  outside_voice: 0,
};

type Observation = Pick<WorkerObservation, "faceCount" | "quality" | "objects" | "objectsChecked" | "timestampMs" | "screenPose">;

interface Track {
  since: number | null;
  lastSeen: number | null;
  shown: boolean;
}

export class CameraAlertTracker {
  private attention = new ScreenAttention();
  private readonly tracks = new Map<CameraAlert, Track>();
  private readonly showMs: Record<CameraAlert, number>;
  private readonly clearMs: number;
  private readonly objectMinConfidence: number;
  private readonly minQuality: number;

  constructor(options: CameraAlertOptions = {}) {
    this.showMs = { ...DEFAULT_SHOW_MS, ...options.showMs };
    this.clearMs = options.clearMs ?? 1_500;
    this.objectMinConfidence = options.objectMinConfidence ?? 0.6;
    this.minQuality = options.minQuality ?? 0.15;
    for (const alert of CAMERA_ALERT_ORDER) this.tracks.set(alert, { since: null, lastSeen: null, shown: false });
  }

  /** Учитывает кадр и возвращает активные предупреждения в порядке `CAMERA_ALERT_ORDER`. */
  observe(observation: Observation): CameraAlert[] {
    const now = observation.timestampMs;
    const dark = observation.quality < this.minQuality;
    const oneFace = !dark && observation.faceCount === 1;
    this.tracks.get("look_away")!.shown = this.attention.observe(oneFace ? observation.screenPose : undefined, now, oneFace);
    this.step("dark", dark, now);
    // В тёмном кадре лица не видны не потому, что человека нет: оценка лиц пропускается.
    if (!dark) {
      this.step("no_face", observation.faceCount === 0, now);
      this.step("multiple_faces", observation.faceCount >= 2, now);
    }
    // Детектор предметов работает не на каждом кадре: непроверенный кадр ничего не меняет.
    if (observation.objectsChecked) {
      const seen = (label: "phone" | "book") =>
        (observation.objects ?? []).some((item) => item.label === label && item.confidence >= this.objectMinConfidence);
      this.step("phone", seen("phone"), now);
      this.step("book", seen("book"), now);
    }
    return this.active();
  }

  /** Нажатие клавиши (только время): взгляд вниз на клавиатуру не считается отведённым. */
  noteTyping(timestampMs: number): void {
    this.attention.noteTyping(timestampMs);
  }

  setMismatch(active: boolean): void {
    this.tracks.get("identity_mismatch")!.shown = active;
  }

  setOutsideVoice(active: boolean): void {
    this.tracks.get("outside_voice")!.shown = active;
  }

  active(): CameraAlert[] {
    return CAMERA_ALERT_ORDER.filter((alert) => this.tracks.get(alert)?.shown);
  }

  reset(): void {
    this.attention = new ScreenAttention();
    for (const track of this.tracks.values()) {
      track.since = null;
      track.lastSeen = null;
      track.shown = false;
    }
  }

  private step(alert: CameraAlert, present: boolean, now: number): void {
    const track = this.tracks.get(alert)!;
    if (present) {
      if (track.since === null || (track.lastSeen !== null && now - track.lastSeen > this.clearMs)) track.since = now;
      track.lastSeen = now;
      if (now - track.since >= this.showMs[alert]) track.shown = true;
      return;
    }
    if (track.lastSeen === null || now - track.lastSeen >= this.clearMs) {
      track.since = null;
      track.shown = false;
    }
  }
}

export function sameAlerts(left: readonly CameraAlert[], right: readonly CameraAlert[]): boolean {
  return left.length === right.length && left.every((alert, index) => alert === right[index]);
}
