import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
vi.mock("../api", () => ({ api: vi.fn() }));
afterEach(() => vi.resetAllMocks());

import { aiEnabled, loadProctoringSettings, normalizeSettings } from "./settings";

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


describe("confirmed proctoring settings", () => {
  it("propagates a network failure instead of enabling default detectors", async () => {
    vi.mocked(api).mockRejectedValue(new Error("Network timeout"));
    await expect(loadProctoringSettings("s")).rejects.toThrow("Network timeout");
  });

  it.each([{}, { proctoring: {} }, { proctoring: { detectors: { face: false } } }])("rejects incomplete settings: %j", async (body) => {
    vi.mocked(api).mockResolvedValue(body);
    await expect(loadProctoringSettings("s")).rejects.toThrow("unavailable or incomplete");
  });

  it("keeps every AI detector off when confirmed by the server", async () => {
    vi.mocked(api).mockResolvedValue({ proctoring: { mode: "HYBRID", detectors: { face: false, objects: false, head_pose: false, audio: false, browser: true } } });
    const settings = await loadProctoringSettings("s");
    expect(aiEnabled(settings)).toBe(false);
    expect(settings.detectors.audio).toBe(false);
    expect(settings.detectors.browser).toBe(true);
  });
});
