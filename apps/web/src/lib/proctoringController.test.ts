import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
vi.mock("../api", () => ({ api: vi.fn() }));

import type { ClientEvent } from "../proctoring/events";
import type { DevicePolicy } from "./examCore";
import { ProctoringController } from "./proctoringController";
import type { ProctoringSettings } from "./types";

const mocks = vi.hoisted(() => ({ queued: [] as ClientEvent[] }));

vi.mock("./proctoringCore", async () => {
  const events = await vi.importActual<typeof import("../proctoring/events")>("../proctoring/events");
  return {
    BROWSER_DETECTOR_EVENTS: events.BROWSER_DETECTOR_EVENTS,
    EVIDENCE_TRIGGERS: new Set(["SCREEN_SHARE_STOP"]),
    monitorBrowserEvents: events.monitorBrowserEvents,
    monitorMediaTrack: events.monitorMediaTrack,
    monitorScreenShare: events.monitorScreenShare,
    flushEvents: vi.fn(async () => 0),
    loadSyncState: vi.fn(async () => ({})),
    queueEvent: vi.fn(async (_sessionId: string, event: ClientEvent) => {
      mocks.queued.push(event);
      return { client_id: `c-${mocks.queued.length}` };
    }),
    startAudioMonitor: vi.fn(() => ({ stop: vi.fn(), resume: vi.fn(async () => undefined) })),
  };
});

vi.mock("./evidenceSession", () => ({
  EvidenceSession: class {
    attach = vi.fn(async () => undefined);
    detach = vi.fn(async () => undefined);
    trigger = vi.fn();
    flushUploads = vi.fn(async () => undefined);
    flushForSubmit = vi.fn(async () => undefined);
    stop = vi.fn();
  },
}));

vi.mock("./aiPipeline", () => ({
  startAiPipeline: vi.fn(() => ({ stop: vi.fn(), fps: () => null })),
}));

class FakeDocument extends EventTarget {
  hidden = false;
  fullscreenElement: unknown = null;
}

class FakeTrack extends EventTarget {
  kind = "video";
  stop = vi.fn();
}

let fakeDocument: FakeDocument;
let fakeWindow: EventTarget;
let getUserMedia: ReturnType<typeof vi.fn>;

const NO_DEVICES: DevicePolicy = { requiresCamera: false, requiresMicrophone: false, requiresScreenShare: false };

function settings(browser: boolean, extra: Partial<ProctoringSettings> = {}): ProctoringSettings {
  return {
    processing_profile: "SERVER_ASSISTED",
    mode: "HYBRID",
    detectors: { face: true, objects: true, audio: true, head_pose: true, browser },
    require_fullscreen: true,
    allow_copy_paste: false,
    offline_action: "CONTINUE",
    ...extra,
  };
}

function queuedTypes(): string[] {
  return mocks.queued.map((event) => event.event_type);
}

/** Tab switch, window blur, full-screen exit, copy and a network loss — all during the attempt. */
function studentLeavesAndCopies(): void {
  fakeDocument.hidden = true;
  fakeDocument.dispatchEvent(new Event("visibilitychange"));
  fakeDocument.hidden = false;
  vi.advanceTimersByTime(1_000);
  fakeWindow.dispatchEvent(new Event("blur"));
  vi.advanceTimersByTime(1_000);
  fakeDocument.fullscreenElement = null;
  fakeDocument.dispatchEvent(new Event("fullscreenchange"));
  fakeDocument.dispatchEvent(new Event("copy"));
  fakeWindow.dispatchEvent(new Event("offline"));
}

function cameraStream(track: FakeTrack): MediaStream {
  return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] } as unknown as MediaStream;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.queued.length = 0;
  fakeDocument = new FakeDocument();
  fakeDocument.fullscreenElement = {};
  fakeWindow = new EventTarget();
  getUserMedia = vi.fn();
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("browser and screen detector (detectors.browser)", () => {
  it("records tab, focus, full-screen and screen-share events when the detector is on", async () => {
    const controller = new ProctoringController("session-1", { ...NO_DEVICES, requiresScreenShare: true }, vi.fn(), settings(true));
    await controller.start();
    fakeDocument.dispatchEvent(new Event("copy"));
    expect(queuedTypes()).toEqual([]); // nothing is recorded before the attempt starts
    controller.setArmed(true);
    studentLeavesAndCopies();
    expect(queuedTypes()).toEqual(["SCREEN_SHARE_STOP", "TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "COPY_PASTE", "NETWORK_LOST"]);
    controller.stop();
  });

  it("does not record them when the policy turns the detector off", async () => {
    const onState = vi.fn();
    const controller = new ProctoringController("session-2", { ...NO_DEVICES, requiresScreenShare: true }, onState, settings(false));
    await controller.start();
    controller.setArmed(true);
    studentLeavesAndCopies();
    // Copy/paste follows allow_copy_paste; a network loss is a technical event.
    expect(queuedTypes()).toEqual(["COPY_PASTE", "NETWORK_LOST"]);
    // The student still sees the real state: screen not shared, full screen left.
    expect(controller.state.screen).toBe("inactive");
    expect(controller.state.fullscreen).toBe(false);
    controller.stop();
  });

  it("keeps device-loss technical events when the detector is off", async () => {
    getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const controller = new ProctoringController("session-3", { ...NO_DEVICES, requiresCamera: true }, vi.fn(), settings(false));
    const started = controller.start();
    controller.setArmed(true);
    await started;
    expect(queuedTypes()).toEqual(["CAMERA_LOST"]);
    controller.stop();
  });
});

describe("AI status", () => {
  it("is 'not required' (not 'unavailable') for an exam without a camera", () => {
    const controller = new ProctoringController("session-4", NO_DEVICES, vi.fn(), settings(true));
    expect(controller.state.ai).toBe("not_required");
    expect(controller.state.aiReason).toBe("CAMERA_NOT_REQUIRED");
  });

  it("is 'disabled' when the policy switches the video detectors off", () => {
    const manual = settings(true, { mode: "MANUAL" });
    const controller = new ProctoringController("session-5", { ...NO_DEVICES, requiresCamera: true }, vi.fn(), manual);
    expect(controller.state.ai).toBe("disabled");
  });
});

describe("camera reconnect (B14)", () => {
  it("offers a reconnect when the required camera does not start during the attempt (after a reload)", async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException("busy", "NotReadableError"));
    const controller = new ProctoringController("session-6", { ...NO_DEVICES, requiresCamera: true }, vi.fn(), settings(true));
    // After a reload the attempt is already running: arming happens while the camera starts.
    const started = controller.start();
    controller.setArmed(true);
    await started;
    expect(controller.state.camera).toBe("inactive");
    expect(controller.state.cameraIssue).toBe("unavailable");
    expect(mocks.queued.map((event) => [event.event_type, event.payload.reason])).toEqual([["CAMERA_LOST", "unavailable"]]);

    const track = new FakeTrack();
    getUserMedia.mockResolvedValueOnce(cameraStream(track));
    await expect(controller.reconnectCamera()).resolves.toBe(true);
    expect(controller.state.camera).toBe("active");
    expect(controller.state.cameraIssue).toBeNull();

    // The camera was working and is lost again: "the camera was disconnected".
    track.dispatchEvent(new Event("ended"));
    expect(controller.state.camera).toBe("inactive");
    expect(controller.state.cameraIssue).toBe("lost");
    controller.stop();
  });

  it("leaves the ready step to its own device prompt until the attempt starts", async () => {
    getUserMedia.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const controller = new ProctoringController("session-7", { ...NO_DEVICES, requiresCamera: true }, vi.fn(), settings(true));
    await controller.start();
    expect(controller.state.camera).toBe("inactive");
    expect(controller.state.cameraIssue).toBeNull();
    expect(queuedTypes()).toEqual([]);
    controller.setArmed(true);
    expect(controller.state.cameraIssue).toBe("unavailable");
    expect(queuedTypes()).toEqual(["CAMERA_LOST"]);
    controller.stop();
  });
});


describe("policy loading failures", () => {
  it("opens no media until settings are confirmed and retries on request", async () => {
    const { startAiPipeline } = await import("./aiPipeline");
    const pipelineCalls = vi.mocked(startAiPipeline).mock.calls.length;
    vi.mocked(api).mockRejectedValueOnce(new Error("policy unavailable"));
    const controller = new ProctoringController("policy-failure", { ...NO_DEVICES, requiresCamera: true }, vi.fn());
    await controller.start();
    expect(controller.state.aiReason).toBe("POLICY_SETTINGS_UNAVAILABLE");
    expect(controller.state.settings).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(vi.mocked(startAiPipeline).mock.calls).toHaveLength(pipelineCalls);
    vi.mocked(api).mockResolvedValueOnce({proctoring: settings(true, {detectors: {face:false, objects:false, audio:false, head_pose:false, browser:true}})});
    getUserMedia.mockResolvedValueOnce(cameraStream(new FakeTrack()));
    expect(await controller.retryDevices()).toBe(true);
    expect(controller.state.ai).toBe("disabled");
    expect(vi.mocked(startAiPipeline).mock.calls).toHaveLength(pipelineCalls);
    controller.stop();
  });
});

it.each(["LOCAL_ONLY", "unknown", undefined])("keeps devices closed for profile %s", async (profile) => {
  const controller = new ProctoringController("protected", {
    requiresCamera: true, requiresMicrophone: true, requiresScreenShare: true,
  }, vi.fn(), settings(true, { processing_profile: profile }));
  await controller.start();
  controller.setArmed(true);
  expect(await controller.acquireScreen()).toBe(false);
  expect(await controller.retryDevices()).toBe(false);
  expect(await controller.reconnectCamera()).toBe(false);
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(mocks.queued).toHaveLength(0);
  controller.stop();
});
