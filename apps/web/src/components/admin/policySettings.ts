/** Policy settings helpers (pure functions, unit-tested). */

import type { Policy } from "../../lib/types";
import { FACE_MODEL, OBJECT_MODEL } from "../../proctoring/aiModels";
import { AUDIO_MODEL_VERSION } from "../../proctoring/audioMonitor";
import { HEAD_POSE_VERSION_SUFFIX } from "../../proctoring/headPoseTemporal";
import { VOICE_MODEL } from "../../proctoring/voice/voiceModel";
import { DEFAULT_POLICY_SETTINGS, type PolicySettings } from "../../lib/types/accounts";

const AI_DETECTORS = ["face", "objects", "audio", "head_pose"] as const;

/** Stored (normalized) settings of a version, with defaults for anything missing. */
export function settingsFrom(policy?: Policy | null): PolicySettings {
  const raw = (policy?.settings_json ?? {}) as Partial<PolicySettings>;
  return {
    ...DEFAULT_POLICY_SETTINGS,
    ...raw,
    detectors: { ...DEFAULT_POLICY_SETTINGS.detectors, ...(raw.detectors ?? {}) },
    risk_weights: { ...(raw.risk_weights ?? {}) },
  };
}

/** Detectors that will actually run: MANUAL mode switches the AI detectors off. */
export function effectiveDetectors(mode: string, settings: PolicySettings): string[] {
  return Object.entries(settings.detectors)
    .filter(([name, enabled]) => enabled && !((mode === "MANUAL" || settings.disable_ai) && (AI_DETECTORS as readonly string[]).includes(name)))
    .map(([name]) => name);
}

/** Detector order on screens: the four AI detectors, then browser control. */
export const DETECTOR_ORDER = ["face", "objects", "head_pose", "audio", "browser"] as const;
export type DetectorKey = (typeof DETECTOR_ORDER)[number];

/** AI detectors (switched off in MANUAL mode); browser control is rule-based. */
export function isAiDetector(name: string): boolean {
  return (AI_DETECTORS as readonly string[]).includes(name);
}

/**
 * Client model behind a detector, as it is written into `model_version` of the events
 * (proctoring/aiModels.ts, audioMonitor.ts, headPoseTemporal.ts). Browser control has no model.
 */
export function detectorModel(name: string): string | null {
  switch (name) {
    case "face":
      return FACE_MODEL.version;
    case "objects":
      return OBJECT_MODEL.version;
    case "head_pose":
      return `${FACE_MODEL.version}${HEAD_POSE_VERSION_SUFFIX}`;
    case "audio":
      return `${AUDIO_MODEL_VERSION}, ${VOICE_MODEL.version}`;
    default:
      return null;
  }
}
