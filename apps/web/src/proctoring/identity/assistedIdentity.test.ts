import { describe, expect, it, vi } from "vitest";

import type { IdentityProbeDecision, IdentityProbeResult } from "../identityMonitor";
import { AssistedIdentity, SERVER_ANCHOR_MS, SERVER_FALLBACK_MS } from "./assistedIdentity";
import type { VerifyResult } from "./service";

const CROP = new ArrayBuffer(4);
const STEP = 3_000;

function setup(server: () => IdentityProbeDecision | IdentityProbeResult | Error, local: () => VerifyResult["decision"] = () => "MATCH") {
  let at = 1_000_000;
  const askServer = vi.fn(async () => {
    const answer = server();
    if (answer instanceof Error) throw answer;
    return typeof answer === "string" ? { decision: answer, similarity: 0.5 } : answer;
  });
  const verifyLocally = vi.fn(async () => ({ decision: local() }));
  const forgetBaseline = vi.fn();
  const identity = new AssistedIdentity({
    askServer, verifyLocally, forgetBaseline, grabPhoto: async () => new Blob(["x"]), now: () => at, random: () => 0.5,
  });
  /** Кадры каждые 3 с в течение `ms`; возвращает решения. */
  const run = async (ms: number, crop: ArrayBuffer | null = CROP) => {
    const decisions: string[] = [];
    for (const end = at + ms; at < end; at += STEP) decisions.push((await identity.check(crop)).decision);
    return decisions;
  };
  return { run, askServer, verifyLocally, forgetBaseline };
}

describe("assisted identity", () => {
  it("keeps the server almost idle during a one-hour exam", async () => {
    const { run, askServer, verifyLocally } = setup(() => "MATCH");
    await run(3_600_000);
    // Прежде — до 100 сверок в минуту с каждого студента, то есть до 6000 за час.
    expect(askServer.mock.calls.length).toBeLessThanOrEqual(3_600_000 / SERVER_ANCHOR_MS + 1);
    expect(verifyLocally.mock.calls.length).toBeGreaterThan(1_100);
  });

  it("does not build a local baseline before the server recognizes the student", async () => {
    const { run, verifyLocally, askServer } = setup(() => "MISMATCH");
    expect(new Set(await run(30_000))).toEqual(new Set(["MISMATCH"]));
    expect(verifyLocally).not.toHaveBeenCalled();
    expect(askServer).toHaveBeenCalledTimes(10);
  });

  it("confirms a local mismatch on the server at once", async () => {
    let person: IdentityProbeDecision = "MATCH";
    const { run, askServer, forgetBaseline } = setup(() => person, () => person as "MATCH" | "MISMATCH");
    await run(30_000);
    expect(askServer).toHaveBeenCalledTimes(1);
    person = "MISMATCH";
    expect(await run(STEP)).toEqual(["MISMATCH"]);
    expect(askServer).toHaveBeenCalledTimes(2);
    expect(forgetBaseline).toHaveBeenCalledOnce();
    person = "MATCH";
    expect(await run(STEP)).toEqual(["MATCH"]);
    await run(30_000);
    expect(askServer).toHaveBeenCalledTimes(3);
  });

  it("does not accuse the student when only the device disagrees", async () => {
    let local: VerifyResult["decision"] = "MATCH";
    const { run, forgetBaseline } = setup(() => "MATCH", () => local);
    await run(6_000);
    local = "MISMATCH";
    expect(await run(STEP)).toEqual(["MATCH"]);
    expect(forgetBaseline).toHaveBeenCalledOnce();
  });

  it.each([["the local model is unavailable", CROP], ["there is no face crop", null]] as const)(
    "falls back to rare server checks when %s", async (_reason, crop) => {
      const { run, askServer } = setup(() => "MATCH", () => "UNAVAILABLE");
      await run(600_000, crop);
      expect(askServer.mock.calls.length).toBeGreaterThan(30);
      expect(askServer.mock.calls.length).toBeLessThanOrEqual(600_000 / SERVER_FALLBACK_MS + 1);
    });

  it("backs off while the server is unreachable, limited or has no reference", async () => {
    for (const [answer, limit] of [
      [new Error("offline"), 21],
      [{ decision: "UNAVAILABLE", similarity: null, retryAfterMs: 30_000 }, 11],
      ["UNAVAILABLE", 6],
      ["UNUSABLE", 10],
    ] as const) {
      const { run, askServer, verifyLocally } = setup(() => answer);
      expect(new Set(await run(300_000))).toEqual(new Set(["UNUSABLE"]));
      expect(askServer.mock.calls.length).toBeLessThanOrEqual(limit);
      expect(verifyLocally).not.toHaveBeenCalled();
    }
  });

  it("keeps comparing on the device when a planned server check fails", async () => {
    let online = true;
    const { run, verifyLocally } = setup(() => (online ? "MATCH" : new Error("offline")));
    await run(STEP);
    online = false;
    const decisions = await run(2 * SERVER_ANCHOR_MS);
    expect(new Set(decisions)).toEqual(new Set(["MATCH"]));
    expect(verifyLocally).toHaveBeenCalledTimes(decisions.length);
  });
});
