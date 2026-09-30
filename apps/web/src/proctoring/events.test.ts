import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorBrowserEvents, monitorScreenShare, startHeartbeat, type ClientEvent } from "./events";

class FakeDocument extends EventTarget {
  hidden = false;
  fullscreenElement: unknown = null;
}

let fakeDocument: FakeDocument;
let fakeWindow: EventTarget;

function eventTypes(emit: ReturnType<typeof vi.fn>): string[] {
  return emit.mock.calls.map((call) => (call[0] as ClientEvent).event_type);
}

beforeEach(() => {
  vi.useFakeTimers();
  fakeDocument = new FakeDocument();
  fakeWindow = new EventTarget();
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser event monitor", () => {
  it("does not double-fire WINDOW_BLUR around TAB_HIDDEN", () => {
    const emit = vi.fn();
    const stop = monitorBrowserEvents(emit);

    // Chrome: blur приходит раньше visibilitychange при переключении вкладки.
    fakeWindow.dispatchEvent(new Event("blur"));
    fakeDocument.hidden = true;
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(200);
    expect(eventTypes(emit)).toEqual(["TAB_HIDDEN"]);

    // blur вскоре после скрытия вкладки (в течение 500 мс) подавляется.
    fakeDocument.hidden = false;
    fakeWindow.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(1_000);
    expect(eventTypes(emit)).toEqual(["TAB_HIDDEN"]);

    // Самостоятельный blur (другое окно поверх, вкладка видима) фиксируется один раз.
    fakeWindow.dispatchEvent(new Event("blur"));
    fakeWindow.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(200);
    expect(eventTypes(emit)).toEqual(["TAB_HIDDEN", "WINDOW_BLUR"]);

    // blur при уже скрытой вкладке игнорируется.
    fakeDocument.hidden = true;
    fakeWindow.dispatchEvent(new Event("blur"));
    vi.advanceTimersByTime(1_000);
    expect(eventTypes(emit)).toEqual(["TAB_HIDDEN", "WINDOW_BLUR"]);
    stop();
  });

  it("reports clipboard use, network loss and calls onOnline", () => {
    const emit = vi.fn();
    const onOnline = vi.fn();
    const stop = monitorBrowserEvents(emit, { onOnline });
    fakeDocument.dispatchEvent(new Event("copy"));
    fakeDocument.dispatchEvent(new Event("paste"));
    fakeWindow.dispatchEvent(new Event("offline"));
    fakeWindow.dispatchEvent(new Event("online"));
    expect(eventTypes(emit)).toEqual(["COPY_PASTE", "COPY_PASTE", "NETWORK_LOST"]);
    expect((emit.mock.calls[0][0] as ClientEvent).payload).toEqual({ kind: "copy" });
    expect((emit.mock.calls[1][0] as ClientEvent).payload).toEqual({ kind: "paste" });
    expect((emit.mock.calls[2][0] as ClientEvent).severity).toBe("technical");
    expect(onOnline).toHaveBeenCalledOnce();
    stop();
    fakeDocument.dispatchEvent(new Event("cut"));
    expect(emit).toHaveBeenCalledTimes(3);
  });
});

describe("heartbeat", () => {
  it("sends on the interval, skips overlapping ticks and stops", async () => {
    let resolveFirst: (() => void) | undefined;
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue(undefined);
    const stop = startHeartbeat(send, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    resolveFirst?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("swallows send failures", async () => {
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    const stop = startHeartbeat(send, 1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(send).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe("screen share monitor", () => {
  it("emits SCREEN_SHARE_STOP once when the display track ends", () => {
    const track = Object.assign(new EventTarget(), {
      kind: "video",
      getSettings: () => ({ displaySurface: "monitor" }),
    });
    const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
    const emit = vi.fn();
    const stop = monitorScreenShare(stream, emit);
    track.dispatchEvent(new Event("ended"));
    track.dispatchEvent(new Event("ended"));
    expect(eventTypes(emit)).toEqual(["SCREEN_SHARE_STOP"]);
    expect((emit.mock.calls[0][0] as ClientEvent).payload).toEqual({ kind: "screen", display_surface: "monitor" });
    stop();
  });
});
