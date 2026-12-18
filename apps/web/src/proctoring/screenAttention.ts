import { median } from "./headPoseTemporal";

// Local feedback only. Never treat these estimates as a verdict or send eye landmarks.
export interface ScreenPose {
  yaw: number;
  pitch: number;
  eyesAway: boolean;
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
  };
}

export class ScreenAttention {
  private neutral: ScreenPose[] = [];
  private since: number | null = null;
  private last = -Infinity;
  private shown = false;

  observe(pose: ScreenPose | undefined, now: number): boolean {
    if (!pose || now - this.last > 850 || now < this.last) {
      this.since = null;
      this.shown = false;
    }
    if (!pose) return false;
    this.last = now;
    // Bound calibration so looking down at the start cannot become the neutral pose.
    if (this.neutral.length < 8 && !pose.eyesAway && Math.abs(pose.yaw) < 16 && Math.abs(pose.pitch) < 17)
      this.neutral.push(pose);
    const yaw = pose.yaw - median(this.neutral.map((p) => p.yaw));
    const pitch = pose.pitch - median(this.neutral.map((p) => p.pitch));
    const margin = this.shown ? 4 : 0;
    const away = pose.eyesAway || Math.abs(yaw) >= 24 - margin || Math.abs(pitch) >= 19 - margin;
    if (!away) {
      this.since = null;
      this.shown = false;
    } else {
      this.since ??= now;
      this.shown = now - this.since >= 700;
    }
    return this.shown;
  }
}
