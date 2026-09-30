import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";

import { factorLabel, incidentTitle, terminationReasonText } from "./incidentText";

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

describe("termination reasons", () => {
  it("translates server codes and keeps the text a proctor typed", () => {
    expect(terminationReasonText(t, "OFFLINE_POLICY")).toBe("R:OFFLINE_POLICY");
    expect(terminationReasonText(t, "WINDOW_CLOSED")).toBe("R:WINDOW_CLOSED");
    expect(terminationReasonText(t, "Посторонний человек помогал студенту")).toBe("Посторонний человек помогал студенту");
    expect(terminationReasonText(t, "offline_policy")).toBe("offline_policy");
  });
});
