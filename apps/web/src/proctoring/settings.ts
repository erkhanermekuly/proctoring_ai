/**
 * Итоговые настройки прокторинга попытки (блок `proctoring` в GET /sessions/{id}: режим,
 * детекторы с учётом режима и приспособлений, полноэкранный режим, копирование).
 */
import { api } from "../api";
import type { DetectorFlags, ProctoringSettings } from "../lib/types";
import { requestSignal } from "./net";

export const DEFAULT_DETECTORS: DetectorFlags = {
  face: true,
  objects: true,
  audio: true,
  head_pose: true,
  browser: true,
};

/** Значения сервера по умолчанию (docs/api/contracts.md, «Политика прокторинга»). */
export const DEFAULT_PROCTORING_SETTINGS: ProctoringSettings = {
  processing_profile: "SERVER_ASSISTED",
  mode: "HYBRID",
  detectors: DEFAULT_DETECTORS,
  require_fullscreen: true,
  allow_copy_paste: false,
};

export function normalizeSettings(raw: Partial<ProctoringSettings> | null | undefined): ProctoringSettings {
  const detectors = { ...DEFAULT_DETECTORS, ...(raw?.detectors ?? {}) };
  const manual = raw?.mode === "MANUAL";
  return {
    processing_profile: raw?.processing_profile,
    policy_version: raw?.policy_version ?? null,
    config_hash: raw?.config_hash ?? null,
    monitoring: raw?.monitoring,
    mode: raw?.mode ?? DEFAULT_PROCTORING_SETTINGS.mode,
    // MANUAL: AI-детекторы выключены, события браузера остаются.
    detectors: manual ? { ...detectors, face: false, objects: false, audio: false, head_pose: false } : detectors,
    require_fullscreen: raw?.require_fullscreen ?? DEFAULT_PROCTORING_SETTINGS.require_fullscreen,
    allow_copy_paste: raw?.allow_copy_paste ?? DEFAULT_PROCTORING_SETTINGS.allow_copy_paste,
    full_recording: Boolean(raw?.full_recording),
    recording_video_bps: raw?.recording_video_bps ?? null,
  };
}

/** Включён ли хотя бы один детектор, которому нужен видеоанализ. */
export function aiEnabled(settings: ProctoringSettings): boolean {
  const { face, objects, head_pose: headPose } = settings.detectors;
  return face || objects || headPose;
}

/** Load confirmed settings; callers must not start monitoring on a policy fetch failure. */
export async function loadProctoringSettings(sessionId: string, signal?: AbortSignal): Promise<ProctoringSettings> {
  const detail = await api<{ proctoring?: Partial<ProctoringSettings> }>(`/sessions/${sessionId}`, {
    signal: requestSignal(15_000, signal),
  });
  const flags = detail?.proctoring?.detectors;
  if (!flags || ["face", "objects", "audio", "head_pose", "browser"].some((key) => typeof flags[key as keyof DetectorFlags] !== "boolean")) {
    throw new Error("Proctoring settings are unavailable or incomplete");
  }
  return normalizeSettings(detail.proctoring);
}
