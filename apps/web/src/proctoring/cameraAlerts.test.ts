import { describe, expect, it } from "vitest";

import { CameraAlertTracker } from "./cameraAlerts";

const frame = (timestampMs: number, faceCount: number, extra: { quality?: number; phone?: number; checked?: boolean } = {}) => ({
  timestampMs,
  faceCount,
  quality: extra.quality ?? 1,
  objectsChecked: extra.checked ?? extra.phone !== undefined,
  objects: extra.phone !== undefined ? [{ label: "phone" as const, confidence: extra.phone }] : [],
});

describe("CameraAlertTracker", () => {
  it("shows several people immediately and hides after the person leaves", () => {
    const tracker = new CameraAlertTracker();
    expect(tracker.observe(frame(0, 2))).toEqual(["multiple_faces"]);
    expect(tracker.observe(frame(600, 2))).toEqual(["multiple_faces"]);
    // One frame with a single face does not make the warning blink.
    expect(tracker.observe(frame(900, 1))).toEqual(["multiple_faces"]);
    expect(tracker.observe(frame(2200, 1))).toEqual([]);
  });

  it("shows a phone as soon as the object detector sees it and keeps it across unchecked frames", () => {
    const tracker = new CameraAlertTracker();
    expect(tracker.observe(frame(0, 1, { phone: 0.3 }))).toEqual([]);
    expect(tracker.observe(frame(500, 1, { phone: 0.7 }))).toEqual(["phone"]);
    expect(tracker.observe(frame(1000, 1))).toEqual(["phone"]);
    expect(tracker.observe(frame(1500, 1, { checked: true }))).toEqual(["phone"]);
    expect(tracker.observe(frame(3100, 1, { checked: true }))).toEqual([]);
  });

  it("reports nobody in view after a second, and a dark frame instead of an empty one", () => {
    const tracker = new CameraAlertTracker();
    tracker.observe(frame(0, 0));
    expect(tracker.observe(frame(1000, 0))).toEqual(["no_face"]);
    const dark = new CameraAlertTracker();
    dark.observe(frame(0, 0, { quality: 0.05 }));
    expect(dark.observe(frame(800, 0, { quality: 0.05 }))).toEqual([]);
    expect(dark.observe(frame(1600, 0, { quality: 0.05 }))).toEqual(["dark"]);
  });
});
