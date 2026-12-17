import { describe, expect, it } from "vitest";

import {
  ServerClock,
  crossedThreshold,
  deadlineToLocal,
  delay,
  formatDuration,
  remainingMs,
  serverOffsetMs,
  timeoutSignal,
} from "./time";

describe("server time helpers", () => {
  it("computes the offset between server and local clocks", () => {
    const local = Date.parse("2026-09-29T10:00:00Z");
    expect(serverOffsetMs("2026-09-29T10:00:30Z", local)).toBe(30_000);
    expect(serverOffsetMs("2026-09-29T09:59:00Z", local)).toBe(-60_000);
    expect(serverOffsetMs("not-a-date", local)).toBe(0);
  });

  it("derives the local deadline from server deadline and server time, not the local clock", () => {
    // Local clock is 2 minutes ahead of the server.
    const local = Date.parse("2026-09-29T10:02:00Z");
    const deadlineLocal = deadlineToLocal("2026-09-29T11:00:00Z", "2026-09-29T10:00:00Z", local);
    expect(deadlineLocal).toBe(Date.parse("2026-09-29T11:02:00Z"));
    expect(remainingMs(deadlineLocal, local)).toBe(60 * 60_000);
    expect(remainingMs(deadlineLocal, deadlineLocal + 5_000)).toBe(0);
  });

  it("re-anchors the clock on every sync", () => {
    const clock = new ServerClock();
    const local = 1_000_000;
    expect(clock.isSynced).toBe(false);
    clock.sync("2026-09-29T10:00:00Z", local);
    expect(clock.isSynced).toBe(true);
    expect(clock.now(local + 10_000)).toBe(Date.parse("2026-09-29T10:00:10Z"));
    expect(clock.remainingTo("2026-09-29T10:05:00Z", local)).toBe(5 * 60_000);
    clock.sync("2026-09-29T10:01:00Z", local); // server jumped forward by a minute
    expect(clock.remainingTo("2026-09-29T10:05:00Z", local)).toBe(4 * 60_000);
    expect(clock.remainingTo(null, local)).toBe(Number.POSITIVE_INFINITY);
  });

  it("reports warning thresholds exactly once when crossed", () => {
    expect(crossedThreshold(301_000, 299_000)).toBe(300_000);
    expect(crossedThreshold(299_000, 298_000)).toBeNull();
    expect(crossedThreshold(61_000, 59_000)).toBe(60_000);
    expect(crossedThreshold(30_000, 0)).toBeNull();
  });

  it("formats durations for the timer", () => {
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(59_000)).toBe("00:59");
    expect(formatDuration(5 * 60_000)).toBe("05:00");
    expect(formatDuration(3_600_000 + 61_000)).toBe("1:01:01");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("--:--");
  });

  it("aborts requests on timeout and propagates the parent's abort reason", async () => {
    const timed = timeoutSignal(10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(timed.aborted).toBe(true);
    expect((timed.reason as DOMException).name).toBe("TimeoutError");

    const parent = new AbortController();
    const child = timeoutSignal(10_000, parent.signal);
    parent.abort();
    expect(child.aborted).toBe(true);
    expect((child.reason as DOMException).name).toBe("AbortError");
  });

  it("detaches from a long-lived parent signal once the request times out", async () => {
    const parent = new AbortController();
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    const add = parent.signal.addEventListener.bind(parent.signal);
    const remove = parent.signal.removeEventListener.bind(parent.signal);
    parent.signal.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean) => {
      added.push(listener);
      add(type, listener, options);
    };
    parent.signal.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: EventListenerOptions | boolean) => {
      removed.push(listener);
      remove(type, listener, options);
    };
    const child = timeoutSignal(5, parent.signal);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(child.aborted).toBe(true);
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  });

  it("delays and can be cancelled", async () => {
    await expect(delay(1)).resolves.toBeUndefined();
    const controller = new AbortController();
    const pending = delay(10_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
  });
});
