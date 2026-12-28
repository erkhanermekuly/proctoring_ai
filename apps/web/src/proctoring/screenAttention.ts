import { median, TYPING_GRACE_MS } from "./headPoseTemporal";

// Local feedback only. Never treat these estimates as a verdict or send eye landmarks.
export interface ScreenPose {
  yaw: number;
  /** Наклон головы в градусах; вниз — отрицательный. */
  pitch: number;
  eyesAway: boolean;
  /** Насколько оба глаза опущены, 0–1. */
  eyesDown?: number;
}

export function screenPose(matrix: number[] | undefined, scores: { categoryName: string; score: number }[]): ScreenPose | undefined {
  if (matrix?.length !== 16) return;
  const [x, y, z] = matrix.slice(8, 11);
  if (![x, y, z].every(Number.isFinite) || Math.hypot(x, y, z) < 0.5) return;
  const values = new Map(scores.map(({ categoryName, score }) => [categoryName, score]));
  const score = (key: string) => values.get(key) ?? 0;
  const pair = (left: string, right: string) =>
    Math.min(score("eyeLook" + left + "Left"), score("eyeLook" + right + "Right"));
  const open = Math.max(score("eyeBlinkLeft"), score("eyeBlinkRight")) < 0.45;
  return {
    yaw: Math.atan2(x, z) * 180 / Math.PI,
    pitch: Math.atan2(y, Math.hypot(x, z)) * 180 / Math.PI,
    eyesAway: open && Math.max(pair("In", "Out"), pair("Out", "In"), pair("Up", "Up"), pair("Down", "Down")) >= 0.66,
    eyesDown: pair("Down", "Down"),
  };
}

const NEUTRAL_SAMPLES = 8;
const EYES_AWAY = 0.66;
/**
 * Взгляд вниз: наклон головы от исходного положения плюс опущенные глаза. Оценка наклона вниз
 * занижена примерно втрое, а опущенные веки модель принимает за моргание, поэтому общие пороги
 * (19° и 0,66) опущенную голову не ловят. Мера: −Δнаклон + 25 × Δглаза. На наборе Pointing'04
 * голова на 45° ниже исходного положения даёт около 23 (половина кадров — от 18 до 25),
 * на 15° ниже — около 9 (от 6 до 11).
 */
const DOWN_LIMIT = 12;
const DOWN_MARGIN = 3;
const EYES_DOWN_WEIGHT = 25;
/** Лицо в кадре есть, а сетка лица пропала (сильный наклон): подсказка держится не дольше этого. */
const HOLD_MS = 5_000;

export class ScreenAttention {
  private neutral: ScreenPose[] = [];
  private since: number | null = null;
  private last = -Infinity;
  private lostAt: number | null = null;
  private shown = false;
  private lastKeyAt: number | null = null;

  /** Студент нажал клавишу: взгляд вниз на клавиатуру подсказку не вызывает. */
  noteTyping(now: number): void {
    this.lastKeyAt = now;
  }

  /** `faceSeen` — детектор видит одно лицо, даже если положение головы оценить не удалось. */
  observe(pose: ScreenPose | undefined, now: number, faceSeen = false): boolean {
    const stale = now - this.last > 850 || now < this.last;
    if (!pose) {
      this.lostAt ??= now;
      // Человек отвернулся и наклонился ещё сильнее: подсказка не должна пропасть.
      if (faceSeen && !stale && this.since !== null && now - this.lostAt < HOLD_MS) {
        this.last = now;
        this.shown = now - this.since >= 700;
        return this.shown;
      }
      this.since = null;
      this.shown = false;
      return false;
    }
    if (stale) {
      this.since = null;
      this.shown = false;
    }
    this.last = now;
    this.lostAt = null;
    // Bound calibration so looking down at the start cannot become the neutral pose.
    if (this.neutral.length < NEUTRAL_SAMPLES && !pose.eyesAway && Math.abs(pose.yaw) < 16 && Math.abs(pose.pitch) < 17)
      this.neutral.push(pose);
    const yaw = pose.yaw - median(this.neutral.map((p) => p.yaw));
    const pitch = pose.pitch - median(this.neutral.map((p) => p.pitch));
    const eyesDown = pose.eyesDown ?? 0;
    const margin = this.shown ? 4 : 0;
    // Без исходного положения мягкий порог дал бы подсказку при обычной посадке ниже камеры.
    const lowered =
      this.neutral.length >= NEUTRAL_SAMPLES &&
      -pitch + EYES_DOWN_WEIGHT * (eyesDown - median(this.neutral.map((p) => p.eyesDown ?? 0))) >= DOWN_LIMIT - (this.shown ? DOWN_MARGIN : 0);
    const down = lowered || -pitch >= 19 - margin || (pose.eyesAway && eyesDown >= EYES_AWAY);
    const elsewhere = Math.abs(yaw) >= 24 - margin || pitch >= 19 - margin || (pose.eyesAway && eyesDown < EYES_AWAY);
    const typing = this.lastKeyAt !== null && now >= this.lastKeyAt && now - this.lastKeyAt < TYPING_GRACE_MS;
    if (!elsewhere && !(down && !typing)) {
      this.since = null;
      this.shown = false;
    } else {
      this.since ??= now;
      this.shown = now - this.since >= 700;
    }
    return this.shown;
  }
}
