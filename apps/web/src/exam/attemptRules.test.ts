import { describe, expect, it } from "vitest";

import type { ProctoringSettings } from "../lib/types";
import { DEFAULT_LIMITS, attemptLimits, offlineRule } from "./attemptRules";

const DETECTORS = { face: true, objects: true, audio: true, head_pose: true, browser: true };

function block(extra: Record<string, unknown>): ProctoringSettings {
  return { mode: "HYBRID", detectors: DETECTORS, require_fullscreen: true, allow_copy_paste: false, ...extra } as ProctoringSettings;
}

describe("attempt limits", () => {
  it("uses the server limits when they are reported", () => {
    const limits = { answer_value_max_bytes: 1_000, answer_file_max_bytes: 20_000_000, identity_check_max_bytes: 500_000 };
    expect(attemptLimits({ limits })).toEqual(limits);
  });

  it("falls back to the defaults for a missing or invalid limit", () => {
    expect(attemptLimits(undefined)).toEqual(DEFAULT_LIMITS);
    expect(attemptLimits({ limits: null })).toEqual(DEFAULT_LIMITS);
    expect(attemptLimits({ limits: { answer_file_max_bytes: 5_000_000, identity_check_max_bytes: -1, answer_value_max_bytes: 1.5 } })).toEqual({
      ...DEFAULT_LIMITS,
      answer_file_max_bytes: 5_000_000,
    });
    expect(DEFAULT_LIMITS).toEqual({ answer_value_max_bytes: 64 * 1024, answer_file_max_bytes: 10 * 1024 * 1024, identity_check_max_bytes: 2 * 1024 * 1024 });
  });
});

describe("offline rule", () => {
  it("reads the policy action and, for TERMINATE, the minutes", () => {
    expect(offlineRule(block({ offline_action: "CONTINUE" }))).toEqual({ action: "CONTINUE", terminateMinutes: null });
    expect(offlineRule(block({ offline_action: "PAUSE", offline_terminate_minutes: 15 }))).toEqual({ action: "PAUSE", terminateMinutes: null });
    expect(offlineRule(block({ offline_action: "TERMINATE", offline_terminate_minutes: 20 }))).toEqual({ action: "TERMINATE", terminateMinutes: 20 });
  });

  it("does not invent minutes or unknown actions", () => {
    expect(offlineRule(block({ offline_action: "TERMINATE" }))).toEqual({ action: "TERMINATE", terminateMinutes: null });
    expect(offlineRule(block({ offline_action: "TERMINATE", offline_terminate_minutes: "20" }))).toEqual({ action: "TERMINATE", terminateMinutes: null });
    expect(offlineRule(block({ offline_action: "SOMETHING" }))).toBeNull();
    expect(offlineRule(block({}))).toBeNull();
    expect(offlineRule(undefined)).toBeNull();
  });
});
