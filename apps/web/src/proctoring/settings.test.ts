import { describe, expect, it } from "vitest";

import { aiEnabled, normalizeSettings } from "./settings";

describe("session proctoring settings", () => {
  it("turns off every AI detector in MANUAL mode but keeps browser events", () => {
    const settings = normalizeSettings({ mode: "MANUAL", detectors: { face: true, objects: true, audio: true, head_pose: true, browser: true } });
    expect(settings.detectors).toEqual({ face: false, objects: false, audio: false, head_pose: false, browser: true });
    expect(aiEnabled(settings)).toBe(false);
  });

  it("applies server defaults and per-detector flags", () => {
    const defaults = normalizeSettings(null);
    expect(defaults).toMatchObject({ mode: "HYBRID", require_fullscreen: true, allow_copy_paste: false });
    const noHeadPose = normalizeSettings({ mode: "HYBRID", detectors: { face: true, objects: false, audio: true, head_pose: false, browser: true } });
    expect(aiEnabled(noHeadPose)).toBe(true);
    expect(noHeadPose.detectors.objects).toBe(false);
  });
});
