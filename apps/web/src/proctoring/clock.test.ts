import { afterEach, describe, expect, it } from "vitest";

import { isServerClockSynced, resetServerClock, serverNow, syncServerClock, toServerIso } from "./clock";

afterEach(() => resetServerClock());

describe("proctoring server clock", () => {
  it("translates local timestamps to server time after a sync", () => {
    const local = Date.parse("2026-09-29T10:03:00.000Z");
    expect(isServerClockSynced()).toBe(false);
    // Часы ПК спешат на 3 минуты: сервер сообщает 10:00:00.
    expect(syncServerClock("2026-09-29T10:00:00Z", local)).toBe(true);
    expect(toServerIso(local + 1_000)).toBe("2026-09-29T10:00:01.000Z");
    expect(serverNow(local)).toBe(Date.parse("2026-09-29T10:00:00Z"));
  });

  it("uses half of the round trip and ignores invalid values", () => {
    const local = Date.parse("2026-09-29T10:00:01.000Z");
    syncServerClock("2026-09-29T10:00:00.000Z", local, 400);
    expect(toServerIso(local)).toBe("2026-09-29T10:00:00.200Z");
    expect(syncServerClock("garbage", local)).toBe(false);
    expect(syncServerClock(undefined, local)).toBe(false);
  });
});
