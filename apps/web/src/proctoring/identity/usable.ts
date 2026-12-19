/**
 * Пригоден ли кадр для сверки личности (план, P0-05: фильтры угла и качества сохраняются).
 * Один и тот же фильтр применяют монитор попытки и AI-воркер, который вырезает лицо: кадр с
 * обрезанным лицом, сильным поворотом головы, темнотой или несколькими лицами не сверяется
 * и не считается несовпадением.
 */
import { yawProxy, type FaceGeometry } from "../aiProtocol";
import type { ScreenPose } from "../screenAttention";

export interface IdentityFrameSample {
  face?: FaceGeometry | null;
  screenPose?: ScreenPose;
  faceCount: number;
  quality: number;
}

export const IDENTITY_MIN_QUALITY = 0.3;
const MAX_PITCH = 17;
const MAX_YAW = 22;
const MAX_YAW_PROXY = 0.25;
const EDGE = 0.01;

export function usableForIdentity(frame: IdentityFrameSample, minQuality = IDENTITY_MIN_QUALITY): boolean {
  if (frame.faceCount !== 1 || frame.quality < minQuality) return false;
  const box = frame.face?.box;
  if (box && (box.x <= EDGE || box.y <= EDGE || box.x + box.width >= 1 - EDGE || box.y + box.height >= 1 - EDGE)) return false;
  const pose = frame.screenPose;
  const turned = pose
    ? Math.abs(pose.pitch) >= MAX_PITCH || Math.abs(pose.yaw) >= MAX_YAW
    : Math.abs(yawProxy(frame.face) ?? 0) >= MAX_YAW_PROXY;
  return !turned;
}
