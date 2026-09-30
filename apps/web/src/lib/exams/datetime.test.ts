import { describe, expect, it } from "vitest";

import { isoToLocalInput, localInputToIso, minutesBetween } from "./datetime";

describe("datetime-local conversion", () => {
  it("round-trips through the local time zone", () => {
    const iso = "2026-10-01T05:30:00Z";
    const local = isoToLocalInput(iso);
    expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(localInputToIso(local)).toBe(iso);
  });

  it("interprets the input as local time", () => {
    const expected = new Date(2026, 9, 1, 9, 15).toISOString().replace(/\.\d{3}Z$/, "Z");
    expect(localInputToIso("2026-10-01T09:15")).toBe(expected);
  });

  it("rejects empty and impossible values", () => {
    expect(localInputToIso("")).toBeNull();
    expect(localInputToIso("2026-02-30T10:00")).toBeNull();
    expect(localInputToIso("tomorrow")).toBeNull();
    expect(isoToLocalInput(null)).toBe("");
    expect(isoToLocalInput("garbage")).toBe("");
  });

  it("measures windows in minutes", () => {
    expect(minutesBetween("2026-10-01T09:00:00Z", "2026-10-01T10:30:00Z")).toBe(90);
  });
});
