import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";

import type { Evidence, Incident } from "../../lib/types";
import type { ReviewCounts } from "./reviewApi";
import {
  axisTicks,
  buildSummary,
  clipsOf,
  defaultIncident,
  formatOffset,
  incidentState,
  laneOf,
  incidentsAt,
  positionOf,
  recordingSpans,
  severityTone,
  spanAt,
  timelineRange,
} from "./reviewModel";

const t = ((key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key)) as unknown as TFunction;
const T0 = Date.parse("2026-09-30T10:00:00Z");
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function incident(id: string, patch: Partial<Incident> = {}): Incident {
  return {
    id,
    session_id: "s",
    status: "NEEDS_REVIEW",
    severity: "low",
    title: "Head Away",
    started_at: at(60),
    ended_at: at(70),
    event_count: 1,
    events: [{ id: `${id}-e`, event_type: "HEAD_AWAY", severity: "low", started_at: at(60), ended_at: at(70), confidence: 0.6, quality_score: 0.9 }],
    created_at: at(60),
    updated_at: at(60),
    primary_event_type: "HEAD_AWAY",
    kind: "AUTO",
    ...patch,
  };
}

const counts = (patch: Partial<ReviewCounts> = {}): ReviewCounts => ({
  total: 0,
  pending: 0,
  needs_review: 0,
  inconclusive: 0,
  confirmed: 0,
  rejected: 0,
  resolved: 0,
  appealed: 0,
  escalated: 0,
  technical: 0,
  ...patch,
});

describe("review model", () => {
  it("maps event types to lanes and severities to bands", () => {
    expect(laneOf("MULTIPLE_FACES")).toBe("video");
    expect(laneOf("VOICE_ACTIVITY")).toBe("audio");
    expect(laneOf("TAB_HIDDEN")).toBe("screen");
    expect(laneOf("PROCTOR_MANUAL")).toBe("proctor");
    expect([severityTone("high"), severityTone("medium"), severityTone("low"), severityTone("technical")]).toEqual(["vio", "sus", "att", "tech"]);
  });

  it("derives the decision state; technical incidents are never pending", () => {
    expect(incidentState(incident("a"))).toBe("pending");
    expect(incidentState(incident("a", { status: "REJECTED" }))).toBe("rejected");
    expect(incidentState(incident("a", { status: "AUTO_GROUPED", kind: "TECHNICAL", severity: "technical" }))).toBe("technical");
  });

  it("positions moments between the attempt start and its end", () => {
    const range = timelineRange({ started_at: at(0), submitted_at: at(600) }, [at(60)], T0 + 10_000_000);
    expect(range).toEqual({ origin: T0, from: T0, to: T0 + 600_000 });
    expect(positionOf(T0 + 300_000, range!)).toBe(50);
    expect(positionOf(T0 - 1, range!)).toBe(0);
    // Идущая попытка — до текущего момента; событие до начала расширяет окно.
    const live = timelineRange({ started_at: at(0), submitted_at: null }, [at(-30)], T0 + 120_000);
    expect(live).toEqual({ origin: T0, from: T0 - 30_000, to: T0 + 120_000 });
  });

  it("formats offsets and axis labels", () => {
    expect(formatOffset(T0 + 2_538_000, T0)).toBe("00:42:18");
    expect(formatOffset(T0 - 5_000, T0)).toBe("−00:00:05");
    const long = axisTicks({ origin: T0, from: T0, to: T0 + 5_040_000 });
    expect(long.map((tick) => tick.label)).toEqual(["00:00", "00:21", "00:42", "01:03", "01:24"]);
    const short = axisTicks({ origin: T0, from: T0, to: T0 + 240_000 });
    expect(short.map((tick) => tick.label)).toEqual(["00:00", "01:00", "02:00", "03:00", "04:00"]);
  });

  it("selects the most serious pending incident by default", () => {
    const low = incident("low");
    const high = incident("high", { severity: "high", started_at: at(300) });
    const decidedHigh = incident("done", { severity: "high", status: "CONFIRMED", reviewable: false });
    expect(defaultIncident([low, high, decidedHigh])?.id).toBe("high");
    expect(defaultIncident([decidedHigh, incident("r", { status: "REJECTED", reviewable: false })])?.id).toBe("done");
    expect(defaultIncident([])).toBeNull();
  });

  it("finds clips by trigger event or by time overlap", () => {
    const base = { session_id: "s", status: "AVAILABLE", media_type: "video/webm", codec: "VP9", size_bytes: 1, duration_ms: 14_000, uploaded_at: null, expires_at: at(9999) };
    const clips: Evidence[] = [
      { ...base, id: "trigger", started_at: at(500), ended_at: at(514), trigger_event_ids: ["x-e"] },
      { ...base, id: "overlap", started_at: at(55), ended_at: at(69), trigger_event_ids: [] },
      { ...base, id: "other", started_at: at(900), ended_at: at(914), trigger_event_ids: [] },
    ];
    expect(clipsOf(incident("x"), clips).map((clip) => clip.id)).toEqual(["trigger", "overlap"]);
  });

  it("builds a deterministic summary from the data", () => {
    const high = incident("high", { severity: "high", primary_event_type: "MULTIPLE_FACES", started_at: at(2538) });
    const lines = buildSummary(t, [incident("a"), high], counts({ total: 2, pending: 1, confirmed: 1, technical: 1 }), { started_at: at(0), submitted_at: at(5040) }, T0, 0);
    expect(lines[0]).toContain('"count":2');
    expect(lines[0]).toContain('"minutes":84');
    expect(lines[1]).toContain('"time":"00:42:18"');
    expect(lines[1]).toContain("proctoring.eventType.MULTIPLE_FACES");
    expect(lines[2]).toContain('"decided":1');
    expect(lines[3]).toContain("review.summary.technical");
    expect(buildSummary(t, [], counts(), { started_at: at(0), submitted_at: null }, T0, 0)).toEqual(["review.summary.none"]);
  });

  it("maps a moment of the attempt to a recording segment, skipping gaps", () => {
    const base = { session_id: "s", status: "AVAILABLE", media_type: "video/webm", codec: "VP8", size_bytes: 1, duration_ms: 60_000, uploaded_at: null, expires_at: at(9999), trigger_event_ids: [], sha256: "x" };
    const segments: Evidence[] = [
      { ...base, id: "second", started_at: at(60), ended_at: at(120) },
      { ...base, id: "first", started_at: at(0), ended_at: at(60) },
      { ...base, id: "after-gap", started_at: at(300), ended_at: at(360) },
      { ...base, id: "pending", status: "PENDING", started_at: at(120), ended_at: at(180) },
    ];
    const spans = recordingSpans(segments);
    expect(spans.map((span) => span.segment.id)).toEqual(["first", "second", "after-gap"]);
    expect(spanAt(spans, T0 + 75_000)).toMatchObject({ span: { segment: { id: "second" } }, offset: 15 });
    expect(spanAt(spans, T0 + 200_000)).toMatchObject({ span: { segment: { id: "after-gap" } }, offset: 0 });
    expect(spanAt(spans, T0 + 400_000)).toBeNull();
  });

  it("finds incidents running at a moment, with a small margin", () => {
    const phone = incident("phone", { started_at: at(100), ended_at: at(104) });
    const voice = incident("voice", { started_at: at(200), ended_at: at(200) });
    expect(incidentsAt([phone, voice], T0 + 102_000).map((item) => item.id)).toEqual(["phone"]);
    expect(incidentsAt([phone, voice], T0 + 201_500).map((item) => item.id)).toEqual(["voice"]);
    expect(incidentsAt([phone, voice], T0 + 150_000)).toEqual([]);
  });
});
