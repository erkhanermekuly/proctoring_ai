import { describe, expect, it } from "vitest";

import { DEFAULT_POLICY_SETTINGS } from "../../lib/types/accounts";
import { DETECTOR_ORDER, detectorModel, effectiveDetectors, isAiDetector, settingsFrom } from "./policySettings";

describe("policy settings", () => {
  it("fills defaults for partial stored settings", () => {
    const settings = settingsFrom({
      id: "p",
      name: "Final",
      version: 1,
      mode: "HYBRID",
      risk_profile: "BALANCED",
      is_active: true,
      settings_json: { offline_action: "TERMINATE", detectors: { audio: false } },
    });
    expect(settings.offline_action).toBe("TERMINATE");
    expect(settings.retention_days).toBe(DEFAULT_POLICY_SETTINGS.retention_days);
    expect(settings.detectors).toEqual({ ...DEFAULT_POLICY_SETTINGS.detectors, audio: false });
  });

  it("keeps custom risk weights and never shares the defaults object", () => {
    const custom = settingsFrom({
      id: "c",
      name: "Custom",
      version: 1,
      mode: "HYBRID",
      risk_profile: "CUSTOM",
      is_active: false,
      settings_json: { risk_weights: { PHONE_DETECTED: 0.9 } },
    });
    expect(custom.risk_weights).toEqual({ PHONE_DETECTED: 0.9 });
    const fresh = settingsFrom(null);
    fresh.risk_weights.TAB_HIDDEN = 0.1;
    expect(DEFAULT_POLICY_SETTINGS.risk_weights).toEqual({});
  });

  it("switches AI detectors off in manual mode", () => {
    expect(effectiveDetectors("MANUAL", DEFAULT_POLICY_SETTINGS)).toEqual(["browser"]);
    expect(effectiveDetectors("HYBRID", DEFAULT_POLICY_SETTINGS)).toHaveLength(5);
  });

  it("disables AI in every mode while keeping browser control and saved preferences", () => {
    const settings = { ...DEFAULT_POLICY_SETTINGS, disable_ai: true };
    for (const mode of ["MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW"]) {
      expect(effectiveDetectors(mode, settings)).toEqual(["browser"]);
    }
    expect(settings.detectors.face).toBe(true);
    expect(effectiveDetectors("HYBRID", { ...settings, disable_ai: false })).toHaveLength(5);
  });

  it("names the client model of every AI detector and none for browser control", () => {
    expect(DETECTOR_ORDER).toEqual(["face", "objects", "head_pose", "audio", "browser"]);
    expect(detectorModel("face")).toMatch(/^mediapipe-blazeface/);
    expect(detectorModel("objects")).toMatch(/^mediapipe-efficientdet/);
    expect(detectorModel("head_pose")).toMatch(/\+yaw-proxy-v1$/);
    expect(detectorModel("audio")).toMatch(/^vad-rms-v1, silero-vad-/);
    expect(detectorModel("browser")).toBeNull();
    expect(isAiDetector("head_pose")).toBe(true);
    expect(isAiDetector("browser")).toBe(false);
  });
});
