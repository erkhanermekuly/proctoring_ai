/**
 * Сверка перед экзаменом на нескольких пригодных кадрах (план, P0-05). Решение принимается
 * только по серии кадров подряд: один неудачный кадр не становится несовпадением, а темнота,
 * поворот головы или сбой камеры дают UNUSABLE — повод повторить, а не подмена личности.
 */
import type { VerifyResult } from "./service";

export type LocalCheckOutcome = "MATCH" | "MISMATCH" | "UNUSABLE" | "NO_TEMPLATE" | "UNAVAILABLE";

export interface LocalCheckOptions {
  /** Следующее выровненное лицо или null, если за отведённое время пригодного кадра не было. */
  nextCrop: (timeoutMs: number) => Promise<ArrayBuffer | null>;
  verify: (crop: ArrayBuffer) => Promise<VerifyResult>;
  /** Сколько пригодных кадров подряд должны дать одно решение. */
  frames?: number;
  timeoutMs?: number;
  now?: () => number;
  onProgress?: (matched: number, frames: number) => void;
}

export const LOCAL_CHECK_FRAMES = 3;
export const LOCAL_CHECK_TIMEOUT_MS = 20_000;

export async function runLocalCheck(options: LocalCheckOptions): Promise<LocalCheckOutcome> {
  const frames = options.frames ?? LOCAL_CHECK_FRAMES;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? LOCAL_CHECK_TIMEOUT_MS);
  let matched = 0;
  let mismatched = 0;
  while (now() < deadline) {
    const crop = await options.nextCrop(deadline - now());
    if (!crop) break;
    const result = await options.verify(crop);
    if (result.decision === "UNAVAILABLE") return result.reason === "NO_TEMPLATE" ? "NO_TEMPLATE" : "UNAVAILABLE";
    if (result.decision === "MATCH") {
      matched += 1;
      mismatched = 0;
    } else if (result.decision === "MISMATCH") {
      mismatched += 1;
      matched = 0;
    }
    options.onProgress?.(matched, frames);
    if (matched >= frames) return "MATCH";
    if (mismatched >= frames) return "MISMATCH";
  }
  return "UNUSABLE";
}

/** Собирает `count` пригодных кадров для шаблона устройства; меньше — если время вышло. */
export async function collectCrops(
  nextCrop: (timeoutMs: number) => Promise<ArrayBuffer | null>,
  count: number,
  timeoutMs = LOCAL_CHECK_TIMEOUT_MS,
  now: () => number = Date.now,
): Promise<ArrayBuffer[]> {
  const deadline = now() + timeoutMs;
  const crops: ArrayBuffer[] = [];
  while (crops.length < count && now() < deadline) {
    const crop = await nextCrop(deadline - now());
    if (!crop) break;
    crops.push(crop);
  }
  return crops;
}
