/**
 * Итоговые настройки прокторинга попытки (блок `proctoring` в GET /sessions/{id}: режим,
 * детекторы с учётом режима и приспособлений, полноэкранный режим, копирование).
 */
import { api, isAbortError } from "../api";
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
  mode: "HYBRID",
  detectors: DEFAULT_DETECTORS,
  require_fullscreen: true,
  allow_copy_paste: false,
};

export function normalizeSettings(raw: Partial<ProctoringSettings> | null | undefined): ProctoringSettings {
  const detectors = { ...DEFAULT_DETECTORS, ...(raw?.detectors ?? {}) };
  const manual = raw?.mode === "MANUAL";
  return {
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

/** Загружает блок `proctoring` попытки; при ошибке — значения по умолчанию. */
export async function loadProctoringSettings(sessionId: string, signal?: AbortSignal): Promise<ProctoringSettings> {
  try {
    const detail = await api<{ proctoring?: Partial<ProctoringSettings> }>(`/sessions/${sessionId}`, {
      signal: requestSignal(15_000, signal),
    });
    return normalizeSettings(detail?.proctoring);
  } catch (error) {
    if (isAbortError(error) && signal?.aborted) throw error;
    return normalizeSettings(null);
  }
}
