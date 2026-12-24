import { describe, expect, it, vi } from "vitest";

import type { ClientEvent } from "../events";
import { mouthGap } from "./mouth";
import { OutsiderVoiceDetector } from "./outsiderVoice";
import { OUTSIDER_VOICE_VERSION, VOICE_FRAME_MS } from "./voiceModel";

const START = Date.parse("2026-12-24T09:00:00Z");
const BATCH_MS = 4 * VOICE_FRAME_MS;

type Lips = (elapsedMs: number) => number | null;
/** Measured on webcam recordings: still lips keep within ~0.004, speaking ones swing by 0.05 and more. */
const still: Lips = (at) => 0.004 + 0.002 * Math.sin(at / 90);
const talking: Lips = (at) => 0.03 + 0.03 * Math.sin(at / 110);

function setup() {
  const events: ClientEvent[] = [];
  const active: number[] = [];
  const changes: boolean[] = [];
  const detector = new OutsiderVoiceDetector((event) => events.push(event));
  detector.onActive = (at) => active.push(at);
  detector.onChange = (value) => changes.push(value);
  let clock = 0;
  /** Plays `ms` of the exam: speech or silence in the microphone and lips in the camera at `fps`. */
  const play = (ms: number, speech: number, lips: Lips, fps = 5) => {
    const end = clock + ms;
    let nextFrame = clock;
    while (clock < end) {
      clock += BATCH_MS;
      for (; nextFrame <= clock; nextFrame += 1_000 / fps) detector.observeMouth(lips(nextFrame), START + nextFrame);
      detector.observeSpeech([speech, speech, speech, speech], START + clock);
    }
  };
  return { detector, events, active, changes, play };
}

describe("outsider voice", () => {
  it("reports one event when speech is heard and the student's lips do not move", () => {
    const { events, active, changes, play } = setup();
    play(3_000, 0.02, still);
    expect(events).toEqual([]);
    play(4_000, 0.97, still);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event_type: "MULTIPLE_SPEAKERS",
      source: "client_ai",
      severity: "high",
      model_version: OUTSIDER_VOICE_VERSION,
      quality_score: 1,
      payload: { reason: "speech_without_lip_movement" },
    });
    expect(OUTSIDER_VOICE_VERSION.length).toBeLessThanOrEqual(100);
    expect(events[0].confidence).toBeGreaterThan(0.6);
    expect(events[0].confidence).toBeLessThanOrEqual(1);
    // The clip starts from the speech itself, not from the moment of the decision.
    expect(Date.parse(events[0].started_at)).toBeGreaterThanOrEqual(START + 2_900);
    expect(Date.parse(events[0].started_at)).toBeLessThan(START + 3_600);
    // The voice goes on: the clip is extended, no second event.
    expect(active.length).toBeGreaterThan(5);
    expect(changes).toEqual([true]);
  });

  it("does not react when the student speaks", () => {
    for (const fps of [10, 5, 2.5]) {
      const { events, play } = setup();
      play(20_000, 0.99, talking, fps);
      expect(events, `${fps} fps`).toEqual([]);
    }
  });

  it("does not react to noise, however loud, and to short sounds", () => {
    const { events, play } = setup();
    play(20_000, 0.5, still);
    for (let sound = 0; sound < 6; sound += 1) {
      play(256, 0.95, still);
      play(5_000, 0.05, still);
    }
    expect(events).toEqual([]);
  });

  it("adds up short hints with pauses between them", () => {
    const { events, play } = setup();
    for (let hint = 0; hint < 3; hint += 1) {
      play(768, 0.95, still);
      play(1_000, 0.02, still);
    }
    expect(events).toHaveLength(1);
  });

  it("hears the other person after the student stops talking", () => {
    const { events, play } = setup();
    play(5_000, 0.98, talking);
    expect(events).toEqual([]);
    play(4_000, 0.98, still);
    expect(events).toHaveLength(1);
  });

  it("draws no conclusion when the lips are not visible or are measured too rarely", () => {
    const hidden = setup();
    hidden.play(10_000, 0.98, () => null);
    expect(hidden.events).toEqual([]);
    const partly = setup();
    partly.play(10_000, 0.98, (at) => (Math.floor(at / 200) % 2 ? null : still(at)));
    expect(partly.events).toEqual([]);
    const rare = setup();
    rare.play(3_000, 0.98, still, 1);
    expect(rare.events).toEqual([]);
  });

  it("starts a new episode only after a long silence", () => {
    const { events, changes, play } = setup();
    play(4_000, 0.98, still);
    play(5_000, 0.02, still);
    play(4_000, 0.98, still);
    expect(events).toHaveLength(1);
    play(12_000, 0.02, still);
    expect(changes).toEqual([true, false]);
    play(4_000, 0.98, still);
    expect(events).toHaveLength(2);
  });

  it("forgets what it heard before the attempt started", () => {
    const { detector, events, changes, play } = setup();
    play(1_400, 0.98, still);
    detector.reset();
    play(1_000, 0.98, still);
    expect(events).toEqual([]);
    expect(changes).toEqual([]);
    play(2_000, 0.98, still);
    expect(events).toHaveLength(1);
    detector.reset();
    expect(changes).toEqual([true, false]);
  });
});

describe("mouth opening", () => {
  const face = (gap: number) => {
    const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
    points[10] = { x: 0.5, y: 0.2 };
    points[152] = { x: 0.5, y: 0.7 };
    points[13] = { x: 0.5, y: 0.5 };
    points[14] = { x: 0.5, y: 0.5 + gap };
    return points;
  };
  const pose = { yaw: 0, pitch: 0, eyesAway: false };

  it("is measured relative to the face height", () => {
    expect(mouthGap(face(0.05), 640, 480, pose)).toBeCloseTo(0.1);
    expect(mouthGap(face(0), 640, 480, pose)).toBe(0);
  });

  it("is unknown without a face or when the head is turned away", () => {
    expect(mouthGap(undefined, 640, 480, pose)).toBeNull();
    expect(mouthGap([], 640, 480, pose)).toBeNull();
    expect(mouthGap(face(0.05), 640, 480, undefined)).toBeNull();
    expect(mouthGap(face(0.05), 640, 480, { ...pose, yaw: -50 })).toBeNull();
    expect(mouthGap(face(0.05), 640, 480, { ...pose, pitch: 40 })).toBeNull();
  });
});

vi.setConfig({ testTimeout: 10_000 });
