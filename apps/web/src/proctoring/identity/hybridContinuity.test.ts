import { afterEach, describe, expect, it, vi } from "vitest";

import { attemptTemplate, holdAttemptTemplate, releaseAttemptTemplate } from "./attemptTemplate";
import { ESTABLISH_GRACE_MS, HybridContinuity } from "./hybridContinuity";
import type { VerifyResult } from "./service";

const crop = () => new ArrayBuffer(4);

function worker(remembered = true) {
  return {
    remember: vi.fn(async () => (remembered ? ({ ok: true } as const) : ({ ok: false, reason: "INCONSISTENT" } as const))),
    verifyRemembered: vi.fn(async (): Promise<VerifyResult> => ({ decision: "MATCH" })),
    stop: vi.fn(),
  };
}

function setup(options: { resumed?: boolean; method?: string | null; identity?: ReturnType<typeof worker> } = {}) {
  const identity = options.identity ?? worker();
  const clock = { now: 0 };
  const onLost = vi.fn();
  const confirmationMethod = vi.fn(async () => (options.method === undefined ? "IN_PERSON" : options.method));
  const continuity = new HybridContinuity({
    sessionId: "s1",
    resumed: options.resumed ?? false,
    confirmationMethod,
    onLost,
    now: () => clock.now,
    hold: (sessionId, crops) => holdAttemptTemplate(sessionId, crops, () => identity),
  });
  return { continuity, identity, clock, onLost, confirmationMethod };
}

const next = async () => crop();

afterEach(() => releaseAttemptTemplate());

describe("attempt template", () => {
  it("belongs to one attempt and is wiped when it ends, another one starts or the user signs out", async () => {
    const [first, second] = [worker(), worker()];
    await holdAttemptTemplate("s1", [crop()], () => first).ready;
    expect(attemptTemplate("s2")).toBeNull();
    releaseAttemptTemplate("s2");
    expect(first.stop).not.toHaveBeenCalled();
    holdAttemptTemplate("s2", [crop()], () => second);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(attemptTemplate("s1")).toBeNull();
    releaseAttemptTemplate();
    expect(second.stop).toHaveBeenCalledOnce();
    expect(attemptTemplate("s2")).toBeNull();
  });

  it("is not kept when it could not be built", async () => {
    const identity = worker(false);
    expect(await holdAttemptTemplate("s1", [crop()], () => identity).ready).toBe(false);
    expect(attemptTemplate("s1")).toBeNull();
    expect(identity.stop).toHaveBeenCalledOnce();
  });
});

describe("continuity of a hybrid attempt", () => {
  it("uses the template of the server check and asks for nothing else", async () => {
    const identity = worker();
    holdAttemptTemplate("s1", [crop()], () => identity);
    const { continuity, confirmationMethod, onLost } = setup({ method: "SERVER_1TO1" });
    expect(continuity.needsTemplate).toBe(false);
    continuity.begin();
    expect((await continuity.probe(crop(), next)).decision).toBe("MATCH");
    identity.verifyRemembered.mockResolvedValueOnce({ decision: "MISMATCH" });
    expect((await continuity.probe(crop(), next)).decision).toBe("MISMATCH");
    expect(confirmationMethod).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });

  it("builds the template before the start when a staff member confirmed the identity", async () => {
    const { continuity, identity, onLost } = setup();
    expect(continuity.needsTemplate).toBe(true);
    expect((await continuity.probe(crop(), next)).decision).toBe("UNUSABLE");
    expect(identity.remember).toHaveBeenCalledWith("s1", [expect.any(ArrayBuffer), expect.any(ArrayBuffer), expect.any(ArrayBuffer)]);
    expect(continuity.needsTemplate).toBe(false);
    continuity.begin();
    expect((await continuity.probe(crop(), next)).decision).toBe("MATCH");
    expect(onLost).not.toHaveBeenCalled();
  });

  it.each(["SERVER_1TO1", null])("does not replace a lost template of the server check (%s)", async (method) => {
    const { continuity, identity, onLost } = setup({ method });
    expect((await continuity.probe(crop(), next)).decision).toBe("UNAVAILABLE");
    await continuity.probe(crop(), next);
    expect(onLost).toHaveBeenCalledOnce();
    expect(identity.remember).not.toHaveBeenCalled();
  });

  it("reports the loss after a reload of a running attempt without waiting for a face", async () => {
    const { continuity, identity, confirmationMethod, onLost } = setup({ resumed: true });
    continuity.begin();
    expect(onLost).toHaveBeenCalledOnce();
    expect((await continuity.probe(crop(), next)).decision).toBe("UNAVAILABLE");
    expect(identity.remember).not.toHaveBeenCalled();
    expect(confirmationMethod).not.toHaveBeenCalled();
  });

  it("finishes a template soon after the start but does not begin one later", async () => {
    const quick = setup();
    quick.continuity.begin();
    quick.clock.now = 5_000;
    await quick.continuity.probe(crop(), next);
    expect(quick.identity.remember).toHaveBeenCalledOnce();
    releaseAttemptTemplate();

    const late = setup();
    late.continuity.begin();
    late.clock.now = ESTABLISH_GRACE_MS + 1;
    await late.continuity.probe(crop(), next);
    expect(late.identity.remember).not.toHaveBeenCalled();
    expect(late.onLost).toHaveBeenCalledOnce();
  });

  it("retries when frames run out and gives up after repeated failures of the model", async () => {
    const { continuity, identity, onLost } = setup();
    expect((await continuity.probe(crop(), async () => null)).decision).toBe("UNUSABLE");
    expect(identity.remember).not.toHaveBeenCalled();
    await continuity.probe(crop(), next);
    identity.verifyRemembered.mockResolvedValue({ decision: "UNAVAILABLE", reason: "ENGINE" });
    await continuity.probe(crop(), next);
    await continuity.probe(crop(), next);
    expect(onLost).not.toHaveBeenCalled();
    await continuity.probe(crop(), next);
    expect(onLost).toHaveBeenCalledOnce();
  });
});
