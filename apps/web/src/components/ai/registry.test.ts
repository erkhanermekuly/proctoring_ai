import { describe, expect, it } from "vitest";

import { FACE_MODEL, OBJECT_MODEL } from "../../proctoring/aiModels";
import { logModule, modelEventCounts } from "./registry";
import type { AiLogEntry, AiStatus } from "./types";

describe("AI centre registry", () => {
  it("attributes 24 h events to the client models by model_version", () => {
    const status = {
      models_last_24h: [
        { model_version: FACE_MODEL.version, events: 3 },
        // События до и после появления наклона вниз относятся к одной строке.
        { model_version: `${FACE_MODEL.version}+yaw-proxy-v1`, events: 2 },
        { model_version: `${FACE_MODEL.version}+head-pose-v2`, events: 3 },
        { model_version: OBJECT_MODEL.version, events: 1 },
        { model_version: "vad-rms-v1", events: 4 },
        { model_version: null, events: 5 },
        { model_version: "something-else", events: 1 },
      ],
    } as AiStatus;
    const { counts, unversioned } = modelEventCounts(status);
    expect(counts).toMatchObject({ face: 3, headPose: 5, objects: 1, voice: 4 });
    expect(unversioned).toBe(6);
  });

  it("maps log entries to modules", () => {
    const entry = (patch: Partial<AiLogEntry>) => ({ kind: "event", event_type: null, ...patch }) as AiLogEntry;
    expect(logModule(entry({ kind: "identity" }))).toBe("ID");
    expect(logModule(entry({ event_type: "HEAD_AWAY" }))).toBe("GAZE");
    expect(logModule(entry({ event_type: "PHONE_DETECTED" }))).toBe("OBJECT");
    expect(logModule(entry({ event_type: "TAB_HIDDEN" }))).toBe("BROWSER");
    expect(logModule(entry({ event_type: "NETWORK_LOST" }))).toBe("SYS");
  });
});
