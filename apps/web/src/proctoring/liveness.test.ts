import { describe, expect, it } from "vitest";

import type { FaceGeometry } from "./aiProtocol";
import { LivenessChallenge, assessFrame, encodeDetails } from "./liveness";

function face(shift: number, width = 0.3, score = 0.95): FaceGeometry {
  return {
    box: { x: 0.3, y: 0.3, width, height: width },
    keypoints: [
      { x: 0.4, y: 0.4 },
      { x: 0.5, y: 0.4 },
      { x: 0.45 + shift * 0.1, y: 0.5 },
    ],
    score,
  };
}

describe("identity frame quality gate", () => {
  it("asks to fix the frame instead of recording anything", () => {
    expect(assessFrame({ faceCount: 0, quality: 1, confidence: 0.9 }).issue).toBe("NO_FACE");
    expect(assessFrame({ faceCount: 2, quality: 1, confidence: 0.9 }).issue).toBe("MULTIPLE_FACES");
    expect(assessFrame({ faceCount: 1, quality: 0.2, confidence: 0.9, face: face(0) }).issue).toBe("TOO_DARK");
    expect(assessFrame({ faceCount: 1, quality: 0.9, confidence: 0.9, face: face(0, 0.05) }).issue).toBe("TOO_FAR");
    expect(assessFrame({ faceCount: 1, quality: 0.9, confidence: 0.9, face: face(0) })).toEqual({ ok: true, issue: null });
  });
});

describe("active liveness", () => {
  it("passes after turning the head to both sides", () => {
    const challenge = new LivenessChallenge({ threshold: 0.18, timeoutMs: 8_000, baselineFrames: 2 });
    challenge.start(0);
    const frame = (shift: number) => ({ faceCount: 1, quality: 0.9, confidence: 0.9, face: face(shift) });
    challenge.observe(frame(0), 100);
    challenge.observe(frame(0), 200);
    expect(challenge.observe(frame(0.3), 1_000)).toBe("running");
    expect(challenge.progress[0]).toBe(1);
    expect(challenge.observe(frame(-0.3), 2_000)).toBe("passed");
  });

  it("times out when the head does not move (static camera)", () => {
    const challenge = new LivenessChallenge({ timeoutMs: 1_000, baselineFrames: 1 });
    challenge.start(0);
    const still = { faceCount: 1, quality: 0.9, confidence: 0.9, face: face(0) };
    challenge.observe(still, 100);
    expect(challenge.observe(still, 500)).toBe("running");
    expect(challenge.observe(still, 1_500)).toBe("timeout");
  });

  it("encodes details as base64url JSON", () => {
    const encoded = encodeDetails({ liveness: { challenge: "turn", passed: false, duration_ms: 1, reason: "TIMEOUT" }, note: "ёж" });
    expect(encoded).not.toMatch(/[+/=]/);
    const json = new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    expect(JSON.parse(json).note).toBe("ёж");
  });
});
