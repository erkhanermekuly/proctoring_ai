import { afterEach, describe, expect, it, vi } from "vitest";

import { requestSignal } from "./http";

afterEach(() => {
  vi.useRealTimers();
});

describe("requestSignal", () => {
  it("times out with a TimeoutError", () => {
    vi.useFakeTimers();
    const signal = requestSignal(undefined, 1_000);
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as DOMException).name).toBe("TimeoutError");
  });

  it("follows the parent signal", () => {
    const parent = new AbortController();
    const signal = requestSignal(parent.signal, 60_000);
    parent.abort();
    expect(signal.aborted).toBe(true);
    expect((signal.reason as DOMException).name).toBe("AbortError");
  });

  it("is aborted immediately when the parent already is", () => {
    const parent = new AbortController();
    parent.abort();
    expect(requestSignal(parent.signal).aborted).toBe(true);
  });
});
