import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../api";
vi.mock("../api", () => ({ api: vi.fn(), apiFetch: vi.fn(), API_BASE: "/api/v1" }));

import type { ClientEvent } from "../proctoring/events";
import { attemptTemplate, holdAttemptTemplate, releaseAttemptTemplate } from "../proctoring/identity/attemptTemplate";
import { resetAttemptPolicies, setDeploymentProfile } from "../proctoring/sessionPolicy";
import type { VoiceMonitorHandle, VoiceMonitorOptions } from "../proctoring/voice/voiceMonitor";
import type { DevicePolicy } from "./examCore";
import { ProctoringController } from "./proctoringController";
import type { ProctoringSettings } from "./types";

// Taken before the fake timers are installed: lets work of real threads (Web Crypto) finish.
const realSetTimeout = globalThis.setTimeout;
const realTurn = () => new Promise<void>((resolve) => void realSetTimeout(resolve, 1));
async function eventually(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 1_000 && !done(); turn += 1) await realTurn();
  // The answer is read after the condition holds: let the reader finish as well.
  for (let turn = 0; turn < 3; turn += 1) await realTurn();
}

type VoiceHandle = VoiceMonitorHandle & { options: VoiceMonitorOptions };

const mocks = vi.hoisted(() => ({
  queued: [] as ClientEvent[],
  local: [] as ClientEvent[],
  evidenceSessions: 0,
  fullRecordings: 0,
  voices: [] as VoiceHandle[],
}));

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
    queueLocalEvent: vi.fn(async (_sessionId: string, event: ClientEvent) => {
      mocks.local.push(event);
      return { seq: mocks.local.length };
    }),
    startAudioMonitor: vi.fn(() => ({ stop: vi.fn(), resume: vi.fn(async () => undefined) })),
  };
});

vi.mock("./evidenceSession", () => ({
  EvidenceSession: class {
    constructor() {
      mocks.evidenceSessions += 1;
    }
    enableFullRecording = vi.fn(() => {
      mocks.fullRecordings += 1;
    });
    attach = vi.fn(async () => undefined);
    detach = vi.fn(async () => undefined);
    trigger = vi.fn();
    flushUploads = vi.fn(async () => undefined);
    flushForSubmit = vi.fn(async () => undefined);
    stop = vi.fn();
  },
}));

vi.mock("../proctoring/voice/voiceMonitor", () => ({
  startVoiceMonitor: vi.fn((_stream: MediaStream, options: VoiceMonitorOptions) => {
    const handle = { options, observeMouth: vi.fn(), reset: vi.fn(), resume: vi.fn(async () => undefined), stop: vi.fn() };
    mocks.voices.push(handle);
    return handle;
  }),
}));

vi.mock("./aiPipeline", () => ({
  startAiPipeline: vi.fn(() => ({ stop: vi.fn(), fps: () => null, noteTyping: vi.fn() })),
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
  mocks.local.length = 0;
  mocks.evidenceSessions = 0;
  mocks.fullRecordings = 0;
  mocks.voices.length = 0;
  resetAttemptPolicies();
  setDeploymentProfile("SERVER_ASSISTED");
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
    expect(controller.liveStreams()).toMatchObject({ screen: null, screenRequired: true });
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

const LOCAL = { processing_profile: "LOCAL_ONLY", policy_version: "local-1", config_hash: "c".repeat(64) };

describe("processing policy (plan P0-01, P0-02)", () => {
  it.each([
    ["an unknown profile", { processing_profile: "unknown" }],
    ["a missing profile", { processing_profile: undefined }],
    ["a local profile of an unknown version", { ...LOCAL, policy_version: "local-2" }],
    ["a local profile without a version", { processing_profile: "LOCAL_ONLY" }],
  ])("keeps devices closed for %s", async (_name, policy) => {
    const controller = new ProctoringController("protected", {
      requiresCamera: true, requiresMicrophone: true, requiresScreenShare: true,
    }, vi.fn(), settings(true, policy));
    await controller.start();
    controller.setArmed(true);
    expect(controller.state.aiReason).toBe("POLICY_UNKNOWN");
    expect(await controller.acquireScreen()).toBe(false);
    expect(await controller.retryDevices()).toBe(false);
    expect(await controller.reconnectCamera()).toBe(false);
    studentLeavesAndCopies();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.local).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    controller.stop();
  });

  it("does not run a server-assisted attempt on a local-only origin", async () => {
    setDeploymentProfile("LOCAL_ONLY");
    const controller = new ProctoringController("old-attempt", { ...NO_DEVICES, requiresCamera: true }, vi.fn(), settings(true));
    await controller.start();
    controller.setArmed(true);
    studentLeavesAndCopies();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    controller.stop();
  });

  it("processes a local-only attempt on the device and sends nothing but closed events", async () => {
    const { startAiPipeline } = await import("./aiPipeline");
    const pipelines = vi.mocked(startAiPipeline).mock.calls.length;
    const track = new FakeTrack();
    getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) =>
      constraints.video ? cameraStream(track) : ({ getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream),
    );
    const controller = new ProctoringController(
      "local-attempt",
      { requiresCamera: true, requiresMicrophone: true, requiresScreenShare: false },
      vi.fn(),
      // A stale snapshot asking for the full recording must not enable it.
      settings(true, { ...LOCAL, full_recording: true, recording_video_bps: 150_000 }),
    );
    await controller.start();
    controller.setArmed(true);
    // The camera, the microphone and the local models run as usual.
    expect(controller.state.camera).toBe("active");
    expect(controller.state.microphone).toBe("active");
    expect(vi.mocked(startAiPipeline).mock.calls).toHaveLength(pipelines + 1);
    studentLeavesAndCopies();
    track.dispatchEvent(new Event("ended"));
    expect(mocks.local.map((event) => event.event_type)).toEqual([
      "TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "COPY_PASTE", "NETWORK_LOST", "CAMERA_LOST",
    ]);
    // No evidence session at all: no ring buffer, clips, recording, upload queue or retry.
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    expect(mocks.fullRecordings).toBe(0);
    expect(controller.liveStreams()).toEqual({ camera: null, screen: null, screenRequired: false });
    // No frame is sent for a server-side face comparison.
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    await controller.flush();
    controller.stop();
    expect(track.stop).toHaveBeenCalled();
  });

  // Приёмка T03: сбой модели — это состояние анализа, а не нарушение.
  it("a model that fails changes the analysis status only: no violation and no media leave the device", async () => {
    const { startAiPipeline } = await import("./aiPipeline");
    const track = new FakeTrack();
    getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) =>
      constraints.video ? cameraStream(track) : ({ getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream),
    );
    let options: Parameters<typeof startAiPipeline>[0] | null = null;
    vi.mocked(startAiPipeline).mockImplementationOnce((given) => {
      options = given;
      return { stop: vi.fn(), fps: () => null, faceCrop: vi.fn(async () => null), noteTyping: vi.fn() };
    });
    const controller = new ProctoringController(
      "local-model-failure",
      { requiresCamera: true, requiresMicrophone: false, requiresScreenShare: false },
      vi.fn(),
      settings(true, LOCAL),
    );
    await controller.start();
    controller.setArmed(true);
    for (const reason of ["START_FAILED", "MODEL_LOAD_FAILED", "INFERENCE_FAILED"]) {
      options!.onStatus("unavailable", reason);
      expect(controller.state.ai).toBe("unavailable");
      expect(controller.state.aiReason).toBe(reason);
    }
    // Ни события, ни клипа, ни записи, ни запроса с кадром: отказ остаётся на устройстве.
    expect(mocks.local).toHaveLength(0);
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    expect(mocks.fullRecordings).toBe(0);
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    // Попытка продолжается, и на запись участника никто не переводит.
    expect(controller.state.camera).toBe("active");
    expect(controller.liveStreams()).toEqual({ camera: null, screen: null, screenRequired: false });
    studentLeavesAndCopies();
    expect(mocks.local.map((event) => event.event_type)).toEqual([
      "TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "COPY_PASTE", "NETWORK_LOST",
    ]);
    expect(mocks.queued).toHaveLength(0);
    controller.stop();
  });
});

describe("on-device identity during a local-only attempt (plan P0-05)", () => {
  const observation = (timestampMs: number) => ({
    faceCount: 1,
    face: null,
    confidence: 0.9,
    quality: 0.9,
    objects: [],
    objectsChecked: false,
    timestampMs,
    modelVersion: "face",
    models: { face: "face", objects: null },
    inferenceMs: 5,
  });

  async function localAttempt(decision: "MATCH" | "MISMATCH" | "UNUSABLE" | "UNAVAILABLE") {
    const { startAiPipeline } = await import("./aiPipeline");
    vi.stubGlobal("Worker", class {});
    const track = new FakeTrack();
    getUserMedia.mockResolvedValue(cameraStream(track));
    const faceCrop = vi.fn(async () => new ArrayBuffer(112 * 112 * 4));
    let options: Parameters<typeof startAiPipeline>[0] | null = null;
    vi.mocked(startAiPipeline).mockImplementationOnce((given) => {
      options = given;
      return { stop: vi.fn(), fps: () => null, faceCrop, noteTyping: vi.fn() };
    });
    const identity = { verify: vi.fn(async () => ({ decision })), stop: vi.fn() };
    const controller = new ProctoringController(
      "local-identity",
      { requiresCamera: true, requiresMicrophone: false, requiresScreenShare: false },
      vi.fn(),
      settings(true, LOCAL),
      "student-1",
      () => identity as never,
    );
    await controller.start();
    controller.setArmed(true);
    const frame = async (at: number) => {
      options!.onObservation?.(observation(at));
      await vi.advanceTimersByTimeAsync(0);
    };
    return { controller, identity, faceCrop, frame };
  }

  it("compares the face in a local worker and records a mismatch after repeated frames", async () => {
    const { controller, identity, faceCrop, frame } = await localAttempt("MISMATCH");
    await frame(1_000);
    await frame(1_200);
    expect(mocks.local).toHaveLength(0);
    await frame(1_400);
    expect(faceCrop).toHaveBeenCalledTimes(3);
    // The owner's template or the start-of-attempt baseline: continuity of presence.
    expect(identity.verify).toHaveBeenLastCalledWith("student-1", expect.any(ArrayBuffer), true);
    expect(mocks.local.map((event) => event.event_type)).toEqual(["IDENTITY_MISMATCH"]);
    expect(mocks.local[0]).toMatchObject({ model_version: "identity-1", payload: { similarity: null } });
    expect(controller.state.cameraAlerts).toContain("identity_mismatch");
    // Nothing is sent for a server-side comparison and nothing is recorded.
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    controller.stop();
    // The decrypted template and temporary features are released with the worker.
    expect(identity.stop).toHaveBeenCalledOnce();
  });

  it.each(["MATCH", "UNUSABLE", "UNAVAILABLE"] as const)("records nothing when the local decision is %s", async (decision) => {
    const { controller, identity, frame } = await localAttempt(decision);
    for (let at = 1_000; at <= 40_000; at += 3_100) await frame(at);
    expect(identity.verify).toHaveBeenCalled();
    expect(mocks.local).toHaveLength(0);
    expect(controller.state.cameraAlerts).not.toContain("identity_mismatch");
    controller.stop();
  });
});

describe("continuity of identity during a hybrid attempt (ADR-013, HYB-04)", () => {
  const HYBRID = { processing_profile: "HYBRID_IDENTITY", policy_version: "hybrid-1", config_hash: "d".repeat(64) };

  async function hybridAttempt(resumed: boolean) {
    const { startAiPipeline } = await import("./aiPipeline");
    vi.stubGlobal("Worker", class {});
    getUserMedia.mockResolvedValue(cameraStream(new FakeTrack()));
    let options: Parameters<typeof startAiPipeline>[0] | null = null;
    vi.mocked(startAiPipeline).mockImplementationOnce((given) => {
      options = given;
      return { stop: vi.fn(), fps: () => null, faceCrop: vi.fn(async () => new ArrayBuffer(4)), noteTyping: vi.fn() };
    });
    const local = vi.fn();
    const controller = new ProctoringController(
      "hybrid-attempt",
      { requiresCamera: true, requiresMicrophone: false, requiresScreenShare: false },
      vi.fn(),
      settings(true, { ...HYBRID, full_recording: true }),
      "student-1",
      local,
    );
    const started = controller.start();
    if (resumed) controller.setArmed(true);
    await started;
    const frame = async (at: number) => {
      options!.onObservation?.({
        faceCount: 1, face: null, confidence: 0.9, quality: 0.9, objects: [], objectsChecked: false,
        timestampMs: at, modelVersion: "face", models: { face: "face", objects: null }, inferenceMs: 5,
      });
      await vi.advanceTimersByTimeAsync(1_000);
    };
    return { controller, frame, local, status: (value: "active" | "unavailable") => options!.onStatus?.(value, undefined) };
  }

  beforeEach(() => {
    vi.mocked(api).mockReset();
    releaseAttemptTemplate();
  });

  it("compares with the template of the check and reports a mismatch as LOCAL_ONLY does", async () => {
    const identity = {
      remember: vi.fn(async () => ({ ok: true }) as const),
      verifyRemembered: vi.fn(async () => ({ decision: "MISMATCH" }) as const),
      stop: vi.fn(),
    };
    await holdAttemptTemplate("hybrid-attempt", [], () => identity).ready;
    const { controller, frame, local } = await hybridAttempt(false);
    // Before the start the template exists already: frames are not compared yet.
    await frame(1_000);
    expect(identity.verifyRemembered).not.toHaveBeenCalled();
    controller.setArmed(true);
    for (const at of [2_000, 3_000, 4_000]) await frame(at);
    expect(mocks.local.map((event) => event.event_type)).toEqual(["IDENTITY_MISMATCH"]);
    expect(controller.state.cameraAlerts).toContain("identity_mismatch");
    // No request of the server, no recording, no template of the device.
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(mocks.evidenceSessions).toBe(0);
    expect(controller.liveStreams()).toEqual({ camera: null, screen: null, screenRequired: false });
    controller.stop();
    expect(identity.stop).not.toHaveBeenCalled();
    releaseAttemptTemplate("hybrid-attempt");
    expect(identity.stop).toHaveBeenCalledOnce();
  });

  it("reports one technical event after a reload and never takes a new template", async () => {
    const { controller, frame } = await hybridAttempt(true);
    for (const at of [1_000, 5_000, 40_000]) await frame(at);
    expect(mocks.local.map((event) => event.event_type)).toEqual(["IDENTITY_UNAVAILABLE"]);
    expect(controller.state.identityUnavailable).toBe(true);
    expect(controller.state.cameraAlerts).not.toContain("identity_mismatch");
    expect(attemptTemplate("hybrid-attempt")).toBeNull();
    expect(vi.mocked(api)).not.toHaveBeenCalled();
    controller.stop();
  });

  it("postpones the report of a loss found before the start until the exam begins", async () => {
    vi.mocked(api).mockResolvedValue({ confirmation_method: "SERVER_1TO1" });
    const { controller, frame } = await hybridAttempt(false);
    await frame(1_000);
    expect(controller.state.identityUnavailable).toBe(true);
    expect(mocks.local).toHaveLength(0);
    controller.setArmed(true);
    expect(mocks.local.map((event) => event.event_type)).toEqual(["IDENTITY_UNAVAILABLE"]);
    controller.stop();
  });

  it("treats a failed detector as the same uncertainty, not as a violation", async () => {
    await holdAttemptTemplate("hybrid-attempt", [], () => ({
      remember: async () => ({ ok: true }) as const,
      verifyRemembered: async () => ({ decision: "MATCH" }) as const,
      stop: () => undefined,
    })).ready;
    const { controller, status } = await hybridAttempt(false);
    controller.setArmed(true);
    status("unavailable");
    status("unavailable");
    expect(mocks.local.map((event) => event.event_type)).toEqual(["IDENTITY_UNAVAILABLE"]);
    status("active");
    expect(controller.state.identityUnavailable).toBe(false);
    controller.stop();
  });
});

describe("identity during a server-assisted attempt", () => {
  it("asks the server once and then compares the face on the device", async () => {
    const { startAiPipeline } = await import("./aiPipeline");
    const { apiFetch } = await import("../api");
    const monitorModule = await import("../proctoring/identityMonitor");
    const grab = vi.fn(async () => new Blob(["photo"]));
    const grabber = vi.spyOn(monitorModule, "createFrameGrabber").mockReturnValue({ grab, close: vi.fn() });
    let serverDecision = "MATCH";
    vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ decision: serverDecision, similarity: 0.1 })));
    vi.stubGlobal("Worker", class {});
    vi.stubGlobal("document", Object.assign(fakeDocument, { createElement: vi.fn() }));
    getUserMedia.mockResolvedValue(cameraStream(new FakeTrack()));
    let options: Parameters<typeof startAiPipeline>[0] | null = null;
    vi.mocked(startAiPipeline).mockImplementationOnce((given) => {
      options = given;
      return { stop: vi.fn(), fps: () => null, faceCrop: async () => new ArrayBuffer(112 * 112 * 4), noteTyping: vi.fn() };
    });
    let localDecision = "MATCH";
    const identity = { status: "ready", verify: vi.fn(async () => ({ decision: localDecision })), forget: vi.fn(), stop: vi.fn() };
    const controller = new ProctoringController(
      "assisted-identity",
      { requiresCamera: true, requiresMicrophone: false, requiresScreenShare: false },
      vi.fn(),
      settings(true),
      "student-1",
      () => identity as never,
    );
    await controller.start();
    controller.setArmed(true);
    const frame = async (at: number) => {
      options!.onObservation?.({
        faceCount: 1, face: null, confidence: 0.9, quality: 0.9, objects: [], objectsChecked: false,
        timestampMs: at, modelVersion: "face", models: { face: "face", objects: null }, inferenceMs: 5,
      });
      await vi.advanceTimersByTimeAsync(3_000);
    };

    // The snapshot is hashed by Web Crypto on a real thread, which fake timers do not wait for.
    await frame(0);
    await eventually(() => vi.mocked(apiFetch).mock.calls.length > 0);
    for (let at = 3_000; at < 60_000; at += 3_000) await frame(at);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(identity.verify.mock.calls.length).toBeGreaterThanOrEqual(18);
    expect(mocks.queued).toHaveLength(0);

    localDecision = serverDecision = "MISMATCH";
    await frame(60_000);
    await eventually(() => mocks.queued.length > 0);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(mocks.queued.map((event) => event.event_type)).toEqual(["IDENTITY_MISMATCH"]);
    expect(controller.state.cameraAlerts).toContain("identity_mismatch");
    controller.stop();
    expect(identity.stop).toHaveBeenCalledOnce();
    grabber.mockRestore();
  });
});

describe("outsider voice (detectors.audio, MULTIPLE_SPEAKERS)", () => {
  const DEVICES: DevicePolicy = { requiresCamera: true, requiresMicrophone: true, requiresScreenShare: false };
  const heard: ClientEvent = {
    event_type: "MULTIPLE_SPEAKERS", source: "client_ai", started_at: "2026-12-24T09:00:00.000Z",
    ended_at: "2026-12-24T09:00:02.000Z", payload: { reason: "speech_without_lip_movement" },
  };

  function devices(): void {
    const track = new FakeTrack();
    getUserMedia.mockImplementation(async (constraints: MediaStreamConstraints) =>
      constraints.video ? cameraStream(track) : ({ getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream),
    );
  }

  async function pipelineOptions() {
    const { startAiPipeline } = await import("./aiPipeline");
    return vi.mocked(startAiPipeline).mock.calls.at(-1)![0];
  }

  it("compares speech with the lips, records the event and warns the student", async () => {
    devices();
    const controller = new ProctoringController("voice-1", DEVICES, vi.fn(), settings(true));
    await controller.start();
    expect(mocks.voices).toHaveLength(1);
    const [voice] = mocks.voices;
    const pipeline = await pipelineOptions();
    expect(pipeline.detectors).toMatchObject({ lips: true });
    // Nothing is recorded or shown before the attempt; the start of the attempt clears the memory.
    voice.options.emit(heard);
    voice.options.onChange?.(true);
    expect(queuedTypes()).toEqual([]);
    expect(controller.state.cameraAlerts).toEqual([]);
    controller.setArmed(true);
    expect(voice.reset).toHaveBeenCalledOnce();

    pipeline.onObservation?.({
      faceCount: 1, face: null, mouthGap: 0.004, confidence: 0.9, quality: 1, objects: [], objectsChecked: false,
      timestampMs: 5_000, modelVersion: "m", models: { face: "m", objects: null }, inferenceMs: 1,
    });
    expect(voice.observeMouth).toHaveBeenCalledExactlyOnceWith(0.004, 5_000);
    voice.options.onChange?.(true);
    voice.options.emit(heard);
    expect(queuedTypes()).toEqual(["MULTIPLE_SPEAKERS"]);
    expect(controller.state.cameraAlerts).toEqual(["outside_voice"]);
    voice.options.onChange?.(false);
    expect(controller.state.cameraAlerts).toEqual([]);
    controller.stop();
    expect(voice.stop).toHaveBeenCalledOnce();
  });

  it("is off with the audio detector, with the event or without a camera", async () => {
    const detectors = { face: true, objects: true, audio: false, head_pose: true, browser: true };
    const monitoring = {
      events: { MULTIPLE_SPEAKERS: false }, alerts: {}, delay: {}, clearMs: 1_500, objectConfidence: 60, minQuality: 15,
    } as unknown as ProctoringSettings["monitoring"];
    const cases: Array<[DevicePolicy, ProctoringSettings]> = [
      [DEVICES, settings(true, { detectors })],
      [DEVICES, settings(true, { monitoring })],
      [{ ...DEVICES, requiresCamera: false }, settings(true)],
    ];
    for (const [index, [policy, options]] of cases.entries()) {
      devices();
      const controller = new ProctoringController(`voice-off-${index}`, policy, vi.fn(), options);
      await controller.start();
      controller.setArmed(true);
      expect(controller.state.microphone).toBe("active");
      if (policy.requiresCamera) expect((await pipelineOptions()).detectors).toMatchObject({ lips: false });
      controller.stop();
    }
    expect(mocks.voices).toHaveLength(0);
  });

  it("sends a local-only attempt's event in the closed schema only", async () => {
    devices();
    const controller = new ProctoringController("voice-local", DEVICES, vi.fn(), settings(true, LOCAL));
    await controller.start();
    controller.setArmed(true);
    mocks.voices[0].options.emit(heard);
    expect(mocks.local.map((event) => event.event_type)).toEqual(["MULTIPLE_SPEAKERS"]);
    expect(mocks.queued).toHaveLength(0);
    expect(mocks.evidenceSessions).toBe(0);
    controller.stop();
  });
});

describe("typing while the head is lowered (detectors.head_pose)", () => {
  const CAMERA: DevicePolicy = { requiresCamera: true, requiresMicrophone: false, requiresScreenShare: false };

  async function started(session: string, options: ProctoringSettings) {
    const { startAiPipeline } = await import("./aiPipeline");
    const track = new FakeTrack();
    getUserMedia.mockImplementation(async () => cameraStream(track));
    const noteTyping = vi.fn();
    vi.mocked(startAiPipeline).mockImplementationOnce(() => ({ stop: vi.fn(), fps: () => null, faceCrop: vi.fn(async () => null), noteTyping }));
    const controller = new ProctoringController(session, CAMERA, vi.fn(), options);
    await controller.start();
    return { controller, noteTyping };
  }

  const key = (repeat = false) => Object.assign(new Event("keydown"), { key: "a", repeat });

  it("passes on the time of a key press and nothing else", async () => {
    const { controller, noteTyping } = await started("typing-1", settings(true));
    vi.setSystemTime(50_000);
    fakeWindow.dispatchEvent(key());
    // Только время: ни клавиша, ни текст дальше не идут, и в события ничего не попадает.
    expect(noteTyping.mock.calls).toEqual([[50_000]]);
    // Удержанная клавиша не должна выключать проверку наклона.
    fakeWindow.dispatchEvent(key(true));
    expect(noteTyping).toHaveBeenCalledOnce();
    controller.setArmed(true);
    fakeWindow.dispatchEvent(key());
    expect(noteTyping).toHaveBeenCalledTimes(2);
    expect(mocks.queued).toHaveLength(0);
    controller.stop();
    fakeWindow.dispatchEvent(key());
    expect(noteTyping).toHaveBeenCalledTimes(2);
  });

  it("does not watch the keyboard when the head pose check is off", async () => {
    const detectors = { face: true, objects: true, audio: true, head_pose: false, browser: true };
    const { controller, noteTyping } = await started("typing-2", settings(true, { detectors }));
    fakeWindow.dispatchEvent(key());
    expect(noteTyping).not.toHaveBeenCalled();
    controller.stop();
  });
});
