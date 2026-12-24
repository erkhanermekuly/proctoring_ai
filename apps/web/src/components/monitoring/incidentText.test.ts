import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";

import { factorLabel, incidentTitle, otherEvents, terminationReasonText } from "./incidentText";

const t = ((key: string, options?: Record<string, unknown>) => {
  if (key.startsWith("proctoring.eventType.")) return `L:${key.split(".").at(-1)}`;
  if (key === "monitoring.risk.combination") return `C:${String(options?.items)}`;
  if (key === "monitoring.risk.carryOver") return "carry";
  if (key.startsWith("monitoring.terminationReasons.")) return `R:${key.split(".").at(-1)}`;
  return key;
}) as unknown as TFunction;

describe("localized incident titles", () => {
  it("uses the primary event type, keeps manual titles as typed", () => {
    expect(incidentTitle(t, { title: "Face Missing", primary_event_type: "PHONE_DETECTED", kind: "AUTO" })).toBe("L:PHONE_DETECTED");
    expect(incidentTitle(t, { title: "Посторонний в кадре", primary_event_type: "PROCTOR_MANUAL", kind: "MANUAL" })).toBe("Посторонний в кадре");
    expect(incidentTitle(t, { title: "Legacy", primary_event_type: null, kind: "AUTO" })).toBe("Legacy");
  });

  it("localizes risk factors, combinations and carried-over risk", () => {
    expect(factorLabel(t, { event_type: "TAB_HIDDEN", contribution: 0.1 })).toBe("L:TAB_HIDDEN");
    expect(factorLabel(t, { combination: ["PHONE_DETECTED", "VOICE_ACTIVITY"], contribution: 0.1 })).toBe("C:L:PHONE_DETECTED + L:VOICE_ACTIVITY");
    expect(factorLabel(t, { carry_over: true, contribution: 0.2 })).toBe("carry");
  });
});

describe("other events of a merged incident", () => {
  const event = (event_type: string, severity: string, started_at: string) => ({ id: started_at, event_type, severity, started_at, ended_at: null, confidence: null, quality_score: null });

  it("keeps an outsider's voice visible behind the primary event, most serious first", () => {
    const events = [
      event("VOICE_ACTIVITY", "low", "2026-12-24T08:00:01Z"),
      event("IDENTITY_MISMATCH", "high", "2026-12-24T08:00:02Z"),
      event("MULTIPLE_SPEAKERS", "high", "2026-12-24T08:00:25Z"),
      event("MULTIPLE_SPEAKERS", "high", "2026-12-24T08:00:04Z"),
    ];
    expect(otherEvents(t, { events, primary_event_type: "IDENTITY_MISMATCH", kind: "AUTO" })).toEqual([
      { type: "MULTIPLE_SPEAKERS", label: "L:MULTIPLE_SPEAKERS", startedAt: ["2026-12-24T08:00:04Z", "2026-12-24T08:00:25Z"] },
      { type: "VOICE_ACTIVITY", label: "L:VOICE_ACTIVITY", startedAt: ["2026-12-24T08:00:01Z"] },
    ]);
  });

  it("adds nothing when the incident has one kind of event or was created by hand", () => {
    const events = [event("MULTIPLE_SPEAKERS", "high", "2026-12-24T08:00:04Z")];
    expect(otherEvents(t, { events, primary_event_type: "MULTIPLE_SPEAKERS", kind: "AUTO" })).toEqual([]);
    expect(otherEvents(t, { events, primary_event_type: "PROCTOR_MANUAL", kind: "MANUAL" })).toEqual([]);
  });
});

describe("termination reasons", () => {
  it("translates server codes and keeps the text a proctor typed", () => {
    expect(terminationReasonText(t, "OFFLINE_POLICY")).toBe("R:OFFLINE_POLICY");
    expect(terminationReasonText(t, "WINDOW_CLOSED")).toBe("R:WINDOW_CLOSED");
    expect(terminationReasonText(t, "Посторонний человек помогал студенту")).toBe("Посторонний человек помогал студенту");
    expect(terminationReasonText(t, "offline_policy")).toBe("offline_policy");
  });
});
