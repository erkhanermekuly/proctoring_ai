import { FACE_MODEL, OBJECT_MODEL, SHAPE_DETECTION_VERSION } from "../../proctoring/aiModels";
import { AUDIO_MODEL_VERSION } from "../../proctoring/audioMonitor";
import { HEAD_POSE_VERSION_SUFFIX, LEGACY_HEAD_POSE_VERSION_SUFFIX } from "../../proctoring/headPoseTemporal";
import { VOICE_MODEL } from "../../proctoring/voice/voiceModel";
import type { AiLogEntry, AiStatus } from "./types";

/**
 * What runs where. Client models come from the registry the student's browser actually loads
 * (`proctoring/aiModels.ts`, `audioMonitor.ts`); their events carry `model_version`, which the
 * server counts, so each row can show its real event count for the last 24 hours.
 */
export type ModelId = "face" | "headPose" | "objects" | "voice" | "browser" | "serverFace";
export type LogModule = "FACE" | "GAZE" | "OBJECT" | "VOICE" | "BROWSER" | "ID" | "SYS";

export interface ModelRow {
  id: ModelId;
  version: string;
  where: "browser" | "server";
  /** Event types the model produces (none for the server comparison: it decides identity). */
  events: string[];
  /** model_version prefixes of events attributed to this row. */
  prefixes: string[];
}

export const MODELS: readonly ModelRow[] = [
  {
    id: "face",
    version: FACE_MODEL.version,
    where: "browser",
    events: ["FACE_MISSING", "MULTIPLE_FACES"],
    prefixes: [FACE_MODEL.version, SHAPE_DETECTION_VERSION],
  },
  { id: "headPose", version: `${FACE_MODEL.version}${HEAD_POSE_VERSION_SUFFIX}`, where: "browser", events: ["HEAD_AWAY"], prefixes: [] },
  { id: "objects", version: OBJECT_MODEL.version, where: "browser", events: ["PHONE_DETECTED", "BOOK_PAPER_DETECTED"], prefixes: [OBJECT_MODEL.version] },
  {
    id: "voice",
    version: `${AUDIO_MODEL_VERSION}, ${VOICE_MODEL.version}`,
    where: "browser",
    events: ["VOICE_ACTIVITY", "MULTIPLE_SPEAKERS"],
    prefixes: [AUDIO_MODEL_VERSION, VOICE_MODEL.version],
  },
  { id: "browser", version: "", where: "browser", events: ["TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "COPY_PASTE", "SCREEN_SHARE_STOP"], prefixes: [] },
  { id: "serverFace", version: "", where: "server", events: [], prefixes: [] },
];

/**
 * Client AI events of the last 24 h per model row (by `model_version`); head pose events carry
 * «<face version>+head-pose-v2» (before v2: «+yaw-proxy-v1») and are counted there, not under
 * the face detector.
 */
export function modelEventCounts(status: AiStatus): { counts: Record<ModelId, number>; unversioned: number } {
  const counts: Record<ModelId, number> = { face: 0, headPose: 0, objects: 0, voice: 0, browser: 0, serverFace: 0 };
  let unversioned = 0;
  for (const usage of status.models_last_24h) {
    const version = usage.model_version;
    if (!version) {
      unversioned += usage.events;
      continue;
    }
    if (version.endsWith(HEAD_POSE_VERSION_SUFFIX) || version.endsWith(LEGACY_HEAD_POSE_VERSION_SUFFIX)) counts.headPose += usage.events;
    else {
      const row = MODELS.find((model) => model.prefixes.some((prefix) => version.startsWith(prefix)));
      if (row) counts[row.id] += usage.events;
      else unversioned += usage.events;
    }
  }
  return { counts, unversioned };
}

export function logModule(entry: AiLogEntry): LogModule {
  if (entry.kind === "identity") return "ID";
  switch (entry.event_type) {
    case "FACE_MISSING":
    case "MULTIPLE_FACES":
      return "FACE";
    case "IDENTITY_MISMATCH":
    case "IDENTITY_UNAVAILABLE":
      return "ID";
    case "HEAD_AWAY":
      return "GAZE";
    case "PHONE_DETECTED":
    case "BOOK_PAPER_DETECTED":
      return "OBJECT";
    case "VOICE_ACTIVITY":
    case "MULTIPLE_SPEAKERS":
      return "VOICE";
    case "CAMERA_LOST":
    case "MIC_LOST":
    case "NETWORK_LOST":
      return "SYS";
    default:
      return "BROWSER";
  }
}
