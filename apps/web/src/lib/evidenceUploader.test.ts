import { beforeEach, describe, expect, it, vi } from "vitest";

const confirmed = new Map<string, string | null>();
const flushEvents = vi.fn(async () => 0);

vi.mock("../proctoring/eventOutbox", () => ({
  resolveConfirmedEvents: vi.fn(async (_session: string, ids: string[]) => {
    const found = new Map<string, string | null>();
    ids.forEach((id) => {
      if (confirmed.has(id)) found.set(id, confirmed.get(id) ?? null);
    });
    return found;
  }),
}));

vi.mock("./proctoringCore", () => ({
  EvidenceUploadQueue: class {},
  clearSessionEvents: vi.fn(),
  hasPendingEvents: vi.fn(async () => false),
  flushEvents: () => flushEvents(),
}));

import { rememberAttemptPolicy, resetAttemptPolicies, setDeploymentProfile } from "../proctoring/sessionPolicy";
import { EvidenceNotReadyError, MediaDisabledError, mediaUploadAllowed, resolveTriggerIds, uploadAccepted, uploadEvidence } from "./evidenceUploader";

beforeEach(() => {
  confirmed.clear();
  flushEvents.mockClear();
});

describe("evidence triggers reference confirmed events only (B8)", () => {
  it("flushes pending events first and waits while the trigger is unconfirmed", async () => {
    await expect(resolveTriggerIds("s1", ["c:a"])).rejects.toBeInstanceOf(EvidenceNotReadyError);
    expect(flushEvents).toHaveBeenCalledOnce();
  });

  it("resolves client ids to server ids after confirmation and drops quarantined ones", async () => {
    confirmed.set("a", "server-a");
    confirmed.set("b", null);
    expect(await resolveTriggerIds("s1", ["c:a", "c:b", "legacy-server-id"])).toEqual(["legacy-server-id", "server-a"]);
    expect(flushEvents).not.toHaveBeenCalled();
  });

  it("confirms after an event flush without failing the job", async () => {
    flushEvents.mockImplementationOnce(async () => {
      confirmed.set("late", "server-late");
      return 1;
    });
    expect(await resolveTriggerIds("s1", ["c:late"])).toEqual(["server-late"]);
  });
});

describe("media uploads follow the processing policy (plan P0-02)", () => {
  const job = {
    id: "clip-1",
    sessionId: "s-local",
    payload: new Blob(["bytes"], { type: "video/webm" }),
    contentType: "video/webm",
    attempts: 0,
    nextAttemptAt: 0,
    sizeBytes: 5,
    createdAt: 0,
  };
  const local = { processing_profile: "LOCAL_ONLY", policy_version: "local-1", config_hash: "a".repeat(64) };

  beforeEach(() => {
    resetAttemptPolicies();
    setDeploymentProfile("SERVER_ASSISTED");
  });

  it("refuses a clip of a local-only attempt before any request", async () => {
    rememberAttemptPolicy("s-local", local);
    expect(mediaUploadAllowed("s-local")).toBe(false);
    await expect(uploadEvidence(job)).rejects.toBeInstanceOf(MediaDisabledError);
    expect(flushEvents).not.toHaveBeenCalled();
  });

  it("refuses every queued clip on a local-only or unknown origin", async () => {
    setDeploymentProfile("LOCAL_ONLY");
    await expect(uploadEvidence({ ...job, sessionId: "old-attempt" })).rejects.toBeInstanceOf(MediaDisabledError);
    setDeploymentProfile(null);
    await expect(uploadEvidence({ ...job, sessionId: "old-attempt" })).rejects.toBeInstanceOf(MediaDisabledError);
    setDeploymentProfile("SERVER_ASSISTED");
    // A queue left by an attempt this tab knows nothing about is not sent either: only a
    // remembered server-assisted policy opens the upload.
    expect(mediaUploadAllowed("old-attempt")).toBe(false);
    await expect(uploadEvidence({ ...job, sessionId: "old-attempt" })).rejects.toBeInstanceOf(MediaDisabledError);
    rememberAttemptPolicy("old-attempt", { processing_profile: "SERVER_ASSISTED", policy_version: "server-1", config_hash: "c".repeat(64) });
    expect(mediaUploadAllowed("old-attempt")).toBe(true);
    expect(uploadAccepted({ sessionId: "old-attempt" })).toBe(true);
    expect(uploadAccepted({ sessionId: "another-attempt" })).toBe(false);
  });
});
