import { describe, expect, it } from "vitest";

import { accommodationDraft, accommodationsPayload, emptyAccommodations, extraMinutes } from "./accommodations";

describe("accommodations", () => {
  it("is empty by default", () => {
    const draft = emptyAccommodations();
    expect(extraMinutes(draft)).toBe(0);
    expect(accommodationsPayload(draft)).toBeNull();
  });

  it("keeps detector order stable and trims the note", () => {
    const draft = { extraTime: "30", detectors: ["head_pose", "face"] as const, note: "  large font " };
    expect(extraMinutes({ ...draft, detectors: [...draft.detectors] })).toBe(30);
    expect(accommodationsPayload({ ...draft, detectors: [...draft.detectors] })).toEqual({
      disabled_detectors: ["face", "head_pose"],
      note: "large font",
    });
  });

  it("rejects invalid extra time", () => {
    expect(extraMinutes({ ...emptyAccommodations(), extraTime: "601" })).toBeNull();
    expect(extraMinutes({ ...emptyAccommodations(), extraTime: "-5" })).toBeNull();
    expect(extraMinutes({ ...emptyAccommodations(), extraTime: "1.5" })).toBeNull();
  });

  it("reads stored accommodations", () => {
    expect(accommodationDraft(15, { disabled_detectors: ["audio"], note: null })).toEqual({
      extraTime: "15",
      detectors: ["audio"],
      note: "",
    });
  });
});
