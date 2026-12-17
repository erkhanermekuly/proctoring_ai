import { describe, expect, it } from "vitest";

import { DEFAULT_POLICY_SETTINGS } from "../types/accounts";
import { normalizeRules, rulesFromExam, rulesFromPolicy } from "./proctoringRules";

describe("exam proctoring rules", () => {
  it("starts from the policy and falls back to HYBRID / BALANCED for unknown values", () => {
    const rules = rulesFromPolicy("RECORDED_REVIEW", "STRICT", { ...DEFAULT_POLICY_SETTINGS, offline_action: "PAUSE" });
    expect(rules.mode).toBe("RECORDED_REVIEW");
    expect(rules.risk_profile).toBe("STRICT");
    expect(rules.offline_action).toBe("PAUSE");
    expect(rules.detectors).toEqual(DEFAULT_POLICY_SETTINGS.detectors);
    expect(rules.detectors).not.toBe(DEFAULT_POLICY_SETTINGS.detectors);
    const unknown = rulesFromPolicy("LEGACY", "", DEFAULT_POLICY_SETTINGS);
    expect(unknown.mode).toBe("HYBRID");
    expect(unknown.risk_profile).toBe("BALANCED");
  });

  it("fills the gaps of a partial server value and keeps null as «follow the policy»", () => {
    expect(rulesFromExam(null)).toBeNull();
    expect(rulesFromExam(undefined)).toBeNull();
    const rules = rulesFromExam({ mode: "MANUAL", detectors: { audio: false } as never });
    expect(rules).toEqual({
      disable_ai: false,
      mode: "MANUAL",
      risk_profile: "BALANCED",
      detectors: { face: true, objects: true, audio: false, head_pose: true, browser: true },
      require_fullscreen: true,
      allow_copy_paste: false,
      offline_action: "CONTINUE",
      offline_terminate_minutes: 15,
      risk_weights: {},
    });
  });

  it("keeps the signal weights only with the CUSTOM profile", () => {
    const base = rulesFromPolicy("HYBRID", "CUSTOM", { ...DEFAULT_POLICY_SETTINGS, risk_weights: { PHONE_DETECTED: 0.3 } });
    expect(normalizeRules(base).risk_weights).toEqual({ PHONE_DETECTED: 0.3 });
    expect(normalizeRules({ ...base, risk_profile: "LOW" }).risk_weights).toEqual({});
  });
});

it("inherits disable_ai and keeps the mode and detector preferences when toggled", () => {
  const inherited = rulesFromPolicy("RECORDED_REVIEW", "LOW", { ...DEFAULT_POLICY_SETTINGS, disable_ai: true });
  expect(inherited.disable_ai).toBe(true);
  expect(inherited.mode).toBe("RECORDED_REVIEW");
  expect(inherited.detectors.face).toBe(true);
  expect(rulesFromExam({ ...inherited, disable_ai: false })?.disable_ai).toBe(false);
});
