/**
 * Accommodations of an assignment (ТЗ §27): extra time (0–600 min) and AI detectors disabled
 * for the student (`face`, `objects`, `audio`, `head_pose`); browser events always stay on.
 */
import { DETECTOR_NAMES, type Accommodations, type DetectorName } from "../types/exams";

export const MAX_EXTRA_MINUTES = 600;

export interface AccommodationDraft {
  extraTime: string;
  detectors: DetectorName[];
  note: string;
}

export function emptyAccommodations(): AccommodationDraft {
  return { extraTime: "0", detectors: [], note: "" };
}

export function accommodationDraft(extraTime: number, accommodations: Accommodations | null): AccommodationDraft {
  return {
    extraTime: String(extraTime),
    detectors: (accommodations?.disabled_detectors ?? []).filter((name) => DETECTOR_NAMES.includes(name)),
    note: accommodations?.note ?? "",
  };
}

/** Parsed extra time or null when invalid. */
export function extraMinutes(draft: AccommodationDraft): number | null {
  const text = draft.extraTime.trim() || "0";
  if (!/^\d+$/.test(text)) return null;
  const minutes = Number(text);
  return minutes <= MAX_EXTRA_MINUTES ? minutes : null;
}

/** `accommodations` for the API: null when nothing is disabled and there is no note. */
export function accommodationsPayload(draft: AccommodationDraft): Accommodations | null {
  const detectors = DETECTOR_NAMES.filter((name) => draft.detectors.includes(name));
  const note = draft.note.trim();
  return detectors.length || note ? { disabled_detectors: detectors, note: note || null } : null;
}
