import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runSystemCheck } from "./systemCheck";

function stream(video: number, audio: number, settings?: Record<string, unknown>): MediaStream {
  const tracks = Array.from({ length: video + audio }, () => ({
    stop: vi.fn(),
    ...(settings ? { getSettings: () => settings } : {}),
  }));
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.slice(0, video),
    getAudioTracks: () => tracks.slice(video),
  } as unknown as MediaStream;
}

const policy = { requiresCamera: true, requiresMicrophone: true, requiresScreenShare: true };

beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { indexedDB: {}, WebSocket: class {} },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      onLine: true,
      hardwareConcurrency: 8,
      mediaDevices: {
        getUserMedia: vi.fn().mockImplementation((constraints: MediaStreamConstraints) =>
          Promise.resolve(constraints.video ? stream(1, 0) : stream(0, 1)),
        ),
        getDisplayMedia: vi.fn().mockResolvedValue(stream(1, 0, { displaySurface: "monitor" })),
      },
    },
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("system check", () => {
  it("checks and releases all required media tracks and probes the API", async () => {
    const result = await runSystemCheck(policy, "/api/v1");
    expect(result).toMatchObject({
      camera: true,
      microphone: true,
      screen_share: true,
      browser_supported: true,
      network_ok: true,
      performance_ok: true,
    });
    expect(result.details.display_surface).toBe("monitor");
    expect(typeof result.details.latency_ms).toBe("number");
    expect(result.details.errors).toEqual([]);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ video: true });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: { noiseSuppression: false, echoCancellation: false, autoGainControl: false },
    });
    expect(navigator.mediaDevices.getDisplayMedia).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/health");
    expect(init.cache).toBe("no-store");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    for (const call of vi.mocked(navigator.mediaDevices.getUserMedia).mock.results) {
      const media = (await call.value) as MediaStream;
      media.getTracks().forEach((track) => expect(track.stop).toHaveBeenCalled());
    }
  });

  it("reports camera denial as a technical failure while the microphone still passes", async () => {
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(
      new DOMException("Denied", "NotAllowedError"),
    );
    const result = await runSystemCheck({ ...policy, requiresScreenShare: false });
    expect(result.camera).toBe(false);
    expect(result.microphone).toBe(true);
    expect(result.details.errors).toEqual([{ check: "camera", code: "NotAllowedError" }]);
  });

  it("rejects screen share of a single window or tab", async () => {
    vi.mocked(navigator.mediaDevices.getDisplayMedia).mockResolvedValueOnce(
      stream(1, 0, { displaySurface: "window" }),
    );
    const result = await runSystemCheck({ ...policy, requiresCamera: false, requiresMicrophone: false });
    expect(result.screen_share).toBe(false);
    expect(result.details.display_surface).toBe("window");
    expect(result.details.errors).toEqual([{ check: "screen_share", code: "DISPLAY_SURFACE_NOT_MONITOR" }]);
  });

  it("accepts screen share when the browser does not report the surface", async () => {
    vi.mocked(navigator.mediaDevices.getDisplayMedia).mockResolvedValueOnce(stream(1, 0));
    const result = await runSystemCheck({ ...policy, requiresCamera: false, requiresMicrophone: false });
    expect(result.screen_share).toBe(true);
    expect(result.details.display_surface).toBeNull();
  });

  it("marks the network as unavailable when the health probe fails or times out", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    let result = await runSystemCheck({ ...policy, requiresScreenShare: false });
    expect(result.network_ok).toBe(false);
    expect(result.details.latency_ms).toBeNull();
    expect(result.details.errors).toEqual([{ check: "network", code: "NETWORK_UNAVAILABLE" }]);

    vi.mocked(fetch).mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    result = await runSystemCheck(policy, "/api/v1", { networkTimeoutMs: 10 });
    expect(result.network_ok).toBe(false);
    expect(result.details.errors).toContainEqual({ check: "network", code: "NETWORK_TIMEOUT" });

    vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 503 }));
    result = await runSystemCheck(policy);
    expect(result.network_ok).toBe(false);
    expect(result.details.errors).toContainEqual({ check: "network", code: "HTTP_503" });
  });
});

describe("system check order", () => {
  it("asks for the screen before camera and microphone prompts consume user activation", async () => {
    const calls: string[] = [];
    vi.mocked(navigator.mediaDevices.getDisplayMedia).mockImplementation(async () => {
      calls.push("screen");
      return stream(1, 0, { displaySurface: "monitor" });
    });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockImplementation(async (constraints?: MediaStreamConstraints) => {
      calls.push(constraints?.video ? "camera" : "microphone");
      return constraints?.video ? stream(1, 0) : stream(0, 1);
    });
    await runSystemCheck(policy, "/api/v1");
    expect(calls).toEqual(["screen", "camera", "microphone"]);
  });

  it("fails a dark flat camera frame and a silent microphone, keeping the measured values", async () => {
    const result = await runSystemCheck({ ...policy, requiresScreenShare: false }, "/api/v1", {
      probes: {
        cameraFrame: vi.fn().mockResolvedValue({ brightness: 3, contrast: 1.2 }),
        microphoneLevel: vi.fn().mockResolvedValue(0),
      },
    });
    expect(result.camera).toBe(false);
    expect(result.microphone).toBe(false);
    expect(result.details.camera_brightness).toBe(3);
    expect(result.details.microphone_level).toBe(0);
    expect(result.details.errors).toEqual([
      { check: "camera", code: "CAMERA_DARK" },
      { check: "microphone", code: "MICROPHONE_SILENT" },
    ]);
  });

  it("passes a lit frame and a live microphone; a dark but detailed room is not a closed lens", async () => {
    const result = await runSystemCheck({ ...policy, requiresScreenShare: false }, "/api/v1", {
      probes: {
        cameraFrame: vi.fn().mockResolvedValue({ brightness: 9, contrast: 14 }),
        microphoneLevel: vi.fn().mockResolvedValue(0.004),
      },
    });
    expect(result.camera).toBe(true);
    expect(result.microphone).toBe(true);
    expect(result.details.errors).toEqual([]);
  });

  it("does not fail devices when the browser cannot measure the signal", async () => {
    const result = await runSystemCheck({ ...policy, requiresScreenShare: false }, "/api/v1", {
      probes: { cameraFrame: vi.fn().mockResolvedValue(null), microphoneLevel: vi.fn().mockResolvedValue(null) },
    });
    expect(result.camera).toBe(true);
    expect(result.microphone).toBe(true);
    expect(result.details.camera_brightness).toBeNull();
    expect(result.details.microphone_level).toBeNull();
  });
});
