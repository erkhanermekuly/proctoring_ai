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

/** Восемь кадров «смотрит на экран»: голова прямо, наклон −4°, глаза слегка опущены. */
function settled(tracker: CameraAlertTracker, until = 700) {
  for (let t = 0; t <= until; t += 100) tracker.observe(down(t, -4, 0.1));
}

const down = (timestampMs: number, pitch: number, eyesDown: number, yaw = 0) => ({
  ...frame(timestampMs, yaw, pitch), screenPose: { yaw, pitch, eyesAway: false, eyesDown },
});

it("warns when the student looks down at the desk, not at the bottom of the screen", () => {
  const tracker = new CameraAlertTracker();
  settled(tracker);
  // Нижний край экрана: голова на 6° ниже, глаза чуть опущены — мера 8,5 при пороге 12.
  for (let t = 800; t <= 3_000; t += 100) expect(tracker.observe(down(t, -10, 0.2))).toEqual([]);
  // Стол или телефон на коленях: голова на 15° ниже, глаза опущены — мера 22.
  for (const t of [3_100, 3_400, 3_700]) expect(tracker.observe(down(t, -19, 0.38))).toEqual([]);
  expect(tracker.observe(down(3_800, -19, 0.38))).toEqual(["look_away"]);
  // Подсказка не мигает на границе и пропадает, когда студент вернулся к экрану.
  expect(tracker.observe(down(3_900, -12, 0.18))).toEqual(["look_away"]);
  expect(tracker.observe(down(4_000, -10, 0.2))).toEqual([]);
});

it("needs the student's own starting position before the lower threshold applies", () => {
  const tracker = new CameraAlertTracker();
  // Камера высоко: обычная посадка уже даёт −18°, исходное положение не набирается.
  for (let t = 0; t <= 3_000; t += 100) expect(tracker.observe(down(t, -18, 0.3))).toEqual([]);
});

it("treats looking down while typing as looking at the keyboard", () => {
  const tracker = new CameraAlertTracker();
  settled(tracker);
  for (let t = 800; t <= 6_000; t += 100) {
    if (t % 1_000 === 0) tracker.noteTyping(t - 50);
    expect(tracker.observe(down(t, -19, 0.38))).toEqual([]);
  }
  // Печатать перестал, вниз смотрит: подсказка через 2 с после клавиши и 0,7 с наблюдения.
  for (let t = 6_100; t <= 8_600; t += 100) expect(tracker.observe(down(t, -19, 0.38))).toEqual([]);
  expect(tracker.observe(down(8_700, -19, 0.38))).toEqual(["look_away"]);
  // Поворот в сторону набор текста не прощает.
  const turned = new CameraAlertTracker();
  settled(turned);
  turned.noteTyping(750);
  turned.observe(frame(800, 30));
  expect(turned.observe(frame(1_500, 30))).toEqual(["look_away"]);
});

it("keeps the warning when the head goes so low that its position is lost, but not for ever", () => {
  const tracker = new CameraAlertTracker();
  settled(tracker);
  tracker.observe(down(800, -19, 0.38));
  const lost = (timestampMs: number) => ({ ...frame(timestampMs), screenPose: undefined });
  expect(tracker.observe(lost(1_200))).toEqual([]);
  for (let t = 1_600; t <= 6_000; t += 400) expect(tracker.observe(lost(t))).toEqual(["look_away"]);
  // Сетка лица может не строиться и по другой причине (маска): дольше 5 с подсказка не держится.
  expect(tracker.observe(lost(6_400))).toEqual([]);
  // Положение головы потеряно без отведённого взгляда: подсказки нет.
  const calm = new CameraAlertTracker();
  settled(calm);
  for (let t = 800; t <= 3_000; t += 400) expect(calm.observe(lost(t))).toEqual([]);
});
