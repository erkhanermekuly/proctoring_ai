import { describe, expect, it } from "vitest";

import { awaitingDocumentRecheck, awaitingFaceReference, awaitingLocalIdentity, awaitingRecordedReview, distinctModes, sessionMode } from "./proctoringMode";

describe("proctoring mode of a monitored session", () => {
  it("defaults to HYBRID when the server sends no mode", () => {
    expect(sessionMode({})).toBe("HYBRID");
    expect(sessionMode({ proctoring_mode: null })).toBe("HYBRID");
    expect(sessionMode({ proctoring_mode: "RECORDED_REVIEW" })).toBe("RECORDED_REVIEW");
  });

  it("locks live actions only while a recorded-review attempt is unfinished", () => {
    for (const status of ["CREATED", "READY", "IN_PROGRESS", "TEMP_OFFLINE", "SUBMITTING"]) {
      expect(awaitingRecordedReview({ proctoring_mode: "RECORDED_REVIEW", status })).toBe(true);
    }
    expect(awaitingRecordedReview({ proctoring_mode: "RECORDED_REVIEW", status: "COMPLETED" })).toBe(false);
    expect(awaitingRecordedReview({ proctoring_mode: "RECORDED_REVIEW", status: "TERMINATED" })).toBe(false);
    for (const mode of ["HYBRID", "MANUAL", "FULL_AI", undefined]) {
      expect(awaitingRecordedReview({ proctoring_mode: mode, status: "IN_PROGRESS" })).toBe(false);
    }
  });

  it("lists distinct modes in order of appearance", () => {
    expect(distinctModes([])).toEqual([]);
    expect(distinctModes([{ proctoring_mode: "HYBRID" }, {}, { proctoring_mode: "RECORDED_REVIEW" }, { proctoring_mode: "HYBRID" }])).toEqual([
      "HYBRID",
      "RECORDED_REVIEW",
    ]);
  });

  it("lists local and hybrid attempts waiting for an in-person identity check", () => {
    const sessions = [
      { id: "a", status: "IDENTITY_CHECK", processing_profile: "LOCAL_ONLY" },
      { id: "b", status: "IDENTITY_CHECK", processing_profile: "HYBRID_IDENTITY" },
      { id: "c", status: "IDENTITY_CHECK", processing_profile: "SERVER_ASSISTED" },
      { id: "d", status: "READY", processing_profile: "HYBRID_IDENTITY" },
    ];
    expect(awaitingLocalIdentity(sessions).map((session) => session.id)).toEqual(["a", "b"]);
  });

  it("lists attempts whose document must be checked again by the server's flag only", () => {
    const sessions = [{ id: "a", identity_recheck_needed: true }, { id: "b", identity_recheck_needed: false }, { id: "c" }];
    expect(awaitingDocumentRecheck(sessions).map((session) => session.id)).toEqual(["a"]);
  });

  it("offers the face reference only for HYBRID_IDENTITY attempts waiting for the check", () => {
    const sessions = [
      { id: "h", status: "IDENTITY_CHECK", processing_profile: "HYBRID_IDENTITY" },
      { id: "l", status: "IDENTITY_CHECK", processing_profile: "LOCAL_ONLY" },
      { id: "s", status: "IDENTITY_CHECK", processing_profile: "SERVER_ASSISTED" },
      { id: "r", status: "READY", processing_profile: "HYBRID_IDENTITY" },
    ];
    expect(awaitingFaceReference(sessions).map((session) => session.id)).toEqual(["h"]);
  });
});
