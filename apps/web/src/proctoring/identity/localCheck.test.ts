import { describe, expect, it, vi } from "vitest";

import type { IdentityDecision } from "./embedding";
import { collectCrops, runLocalCheck } from "./localCheck";
import type { VerifyResult } from "./service";
import { usableForIdentity } from "./usable";

const crop = () => new ArrayBuffer(8);

function check(decisions: Array<IdentityDecision | VerifyResult>, frames = decisions.length + 5) {
  let served = 0;
  const nextCrop = vi.fn(async () => (served++ < frames ? crop() : null));
  const verify = vi.fn(async (): Promise<VerifyResult> => {
    const next = decisions.shift() ?? "UNUSABLE";
    return typeof next === "string" ? { decision: next } : next;
  });
  return { nextCrop, verify, run: () => runLocalCheck({ nextCrop, verify, timeoutMs: 60_000 }) };
}

describe("on-device identity check before the exam (plan P0-05)", () => {
  it("confirms only after several usable frames in a row match", async () => {
    const { run, verify } = check(["MATCH", "MATCH", "MATCH"]);
    expect(await run()).toBe("MATCH");
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it("does not turn a single bad frame into a mismatch", async () => {
    const { run, verify } = check(["MISMATCH", "MATCH", "MISMATCH", "MATCH", "MATCH", "MATCH"]);
    expect(await run()).toBe("MATCH");
    expect(verify).toHaveBeenCalledTimes(6);
  });

  it("reports a mismatch only when several usable frames in a row differ", async () => {
    const { run } = check(["MISMATCH", "MISMATCH", "MISMATCH"]);
    expect(await run()).toBe("MISMATCH");
  });

  it("treats darkness, a turned head or a camera failure as unusable, never as a mismatch", async () => {
    // Unusable frames neither confirm nor refute; the camera then stops delivering frames.
    const dark = check(["UNUSABLE", "MISMATCH", "UNUSABLE", "MISMATCH", "UNUSABLE"], 5);
    expect(await dark.run()).toBe("UNUSABLE");
    const noCamera = check([], 0);
    expect(await noCamera.run()).toBe("UNUSABLE");
    expect(noCamera.verify).not.toHaveBeenCalled();
  });

  it("stops at once when there is no trusted template or the model is unavailable", async () => {
    const missing = check([{ decision: "UNAVAILABLE", reason: "NO_TEMPLATE" }, "MATCH"]);
    expect(await missing.run()).toBe("NO_TEMPLATE");
    expect(missing.verify).toHaveBeenCalledOnce();
    const broken = check([{ decision: "UNAVAILABLE", reason: "ENGINE" }]);
    expect(await broken.run()).toBe("UNAVAILABLE");
  });

  it("gives up when the time is over", async () => {
    let clock = 0;
    const verify = vi.fn(async (): Promise<VerifyResult> => ({ decision: "UNUSABLE" }));
    const nextCrop = vi.fn(async () => {
      clock += 4_000;
      return crop();
    });
    expect(await runLocalCheck({ nextCrop, verify, timeoutMs: 10_000, now: () => clock })).toBe("UNUSABLE");
    expect(verify).toHaveBeenCalledTimes(3);
  });

  it("collects template frames and returns fewer when the camera gives none", async () => {
    let served = 0;
    expect(await collectCrops(async () => (served++ < 2 ? crop() : null), 3)).toHaveLength(2);
    expect(await collectCrops(async () => crop(), 3)).toHaveLength(3);
  });
});

describe("frames usable for identity comparison", () => {
  const face = (x: number, width = 0.3) => ({
    box: { x, y: 0.3, width, height: 0.4 },
    score: 0.9,
    keypoints: [],
  });

  it("accepts one centred, well lit, frontal face", () => {
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.35) })).toBe(true);
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.35), screenPose: { pitch: 3, yaw: -5, eyesAway: false } })).toBe(true);
  });

  it("rejects no face, several faces, darkness, a clipped face and a turned head", () => {
    expect(usableForIdentity({ faceCount: 0, quality: 0.9 })).toBe(false);
    expect(usableForIdentity({ faceCount: 2, quality: 0.9, face: face(0.35) })).toBe(false);
    expect(usableForIdentity({ faceCount: 1, quality: 0.1, face: face(0.35) })).toBe(false);
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.0) })).toBe(false);
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.75) })).toBe(false);
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.35), screenPose: { pitch: 0, yaw: 30, eyesAway: false } })).toBe(false);
    expect(usableForIdentity({ faceCount: 1, quality: 0.9, face: face(0.35), screenPose: { pitch: 25, yaw: 0, eyesAway: false } })).toBe(false);
  });
});
