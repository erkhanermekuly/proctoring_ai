import { expect, it } from "vitest";
import { CameraAlertTracker } from "./cameraAlerts";
import { screenPose } from "./screenAttention";

const frame = (timestampMs: number, yaw = 0, pitch = 0, eyesAway = false) => ({
  timestampMs, faceCount: 1, quality: 1, objects: [], objectsChecked: false,
  screenPose: { yaw, pitch, eyesAway },
});

it.each([[30,0], [-30,0], [0,25], [0,-25]])("warns on sustained turn %i / %i and clears on return", (yaw, pitch) => {
  const tracker = new CameraAlertTracker();
  tracker.observe(frame(0));
  for (const t of [100, 400, 700]) expect(tracker.observe(frame(t, yaw, pitch))).toEqual([]);
  expect(tracker.observe(frame(800, yaw, pitch))).toEqual(["look_away"]);
  expect(tracker.observe(frame(900))).toEqual([]);
});

it("does not join unrelated glances across missing frames or other people", () => {
  const tracker = new CameraAlertTracker();
  tracker.observe(frame(0, 30));
  tracker.observe(frame(400));
  expect(tracker.observe(frame(800, 30))).toEqual([]);
  expect(tracker.observe(frame(2000, 30))).toEqual([]);
  expect(tracker.observe({ ...frame(2700, 30), faceCount: 2 })).toEqual(["multiple_faces"]);
  expect(tracker.observe({ ...frame(3500, 30), quality: 0 })).not.toContain("look_away");
});

it("checks both eyes and ignores blinks", () => {
  const matrix = [1,0,0,0,0,1,0,0,0,0.5,Math.sqrt(0.75),0,0,0,0,1];
  const eyes = ["eyeLookInLeft", "eyeLookOutRight"].map(categoryName => ({ categoryName, score: 0.8 }));
  expect(screenPose(matrix, eyes)?.pitch).toBeCloseTo(30);
  expect(screenPose(matrix, eyes)?.eyesAway).toBe(true);
  expect(screenPose(matrix, eyes.slice(1))?.eyesAway).toBe(false);
  expect(screenPose(matrix, [...eyes, { categoryName: "eyeBlinkLeft", score: 1 }])?.eyesAway).toBe(false);
  const tracker = new CameraAlertTracker();
  tracker.observe(frame(0, 0, 0, true));
  expect(tracker.observe(frame(750, 0, 0, true))).toEqual(["look_away"]);
  tracker.reset();
  expect(tracker.active()).toEqual([]);
});
