import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";

import en from "../../locales/en/monitoring.json";
import kk from "../../locales/kk/monitoring.json";
import ru from "../../locales/ru/monitoring.json";
import { IDENTITY_SOURCES, identityLines, identitySourceText } from "./identitySource";

const t = ((key: string, values?: Record<string, string>) => (values ? `${key}(${Object.values(values).join()})` : key)) as unknown as TFunction;
const identity = { source: "SERVER_VERIFIED", verified_at: null, required: true, rechecked_at: null, continuity_lost_at: null };

describe("identity source", () => {
  it("has a text for every source in the three languages", () => {
    for (const locale of [ru, kk, en]) {
      expect(Object.keys(locale.monitoring.identitySource).sort()).toEqual([...IDENTITY_SOURCES].sort());
    }
  });

  it("never shows an unknown value as a confirmed identity", () => {
    expect(identitySourceText(t, "FUTURE", null, "en")).toBe("monitoring.identitySource.UNAVAILABLE");
    expect(identitySourceText(t, "SERVER_VERIFIED", "2026-12-22T10:00:00Z", "en")).toMatch(/^monitoring\.identitySource\.SERVER_VERIFIED · .+2026/);
  });

  it("reports the interrupted on-device check and the later document check", () => {
    expect(identityLines(t, identity, "en")).toHaveLength(1);
    const lost = identityLines(t, { ...identity, continuity_lost_at: "2026-12-22T10:00:00Z" }, "en");
    expect(lost[1]).toContain("identityLine.lost");
    const checked = identityLines(t, { ...identity, rechecked_at: "2026-12-22T10:05:00Z" }, "en");
    expect(checked[1]).toContain("identityLine.rechecked");
  });

  it("says nothing when the exam did not ask for an identity check", () => {
    expect(identityLines(t, { ...identity, source: "UNAVAILABLE", required: false }, "en")).toEqual([]);
    expect(identityLines(t, { ...identity, source: "UNAVAILABLE" }, "en")).toHaveLength(1);
  });
});
