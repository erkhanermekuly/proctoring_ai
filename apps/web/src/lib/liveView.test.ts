import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posts: { path: string; body: Record<string, unknown> }[] = [];

vi.mock("../api", () => ({
  api: vi.fn(async (path: string, init?: { body?: string }) => {
    if (path === "/live/config") return { enabled: true, ice_servers: [] };
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    posts.push({ path, body });
    return path.startsWith("/sessions/") ? { enabled: true, ice_servers: [] } : undefined;
  }),
}));

import { rememberAttemptPolicy, resetAttemptPolicies, setDeploymentProfile } from "../proctoring/sessionPolicy";
import { LiveResponder, LiveViewer, parseLiveSignal, type LiveSignal, type ViewedStreams, type ViewerState } from "./liveView";

const SERVER = { processing_profile: "SERVER_ASSISTED", policy_version: "server-1", config_hash: "a".repeat(64) };
const LOCAL = { processing_profile: "LOCAL_ONLY", policy_version: "local-1", config_hash: "b".repeat(64) };

class FakePeer {
  static instances: FakePeer[] = [];
  remoteDescription: RTCSessionDescriptionInit | null = null;
  connectionState = "new";
  tracks: { track: unknown; stream: { id: string } }[] = [];
  candidates: RTCIceCandidateInit[] = [];
  closed = false;
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  ontrack: ((event: { track: unknown; streams: { id: string }[] }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  constructor() {
    FakePeer.instances.push(this);
  }
  addTrack(track: unknown, stream: { id: string }) {
    this.tracks.push({ track, stream });
  }
  async createOffer() {
    return { type: "offer", sdp: "offer-sdp" };
  }
  async createAnswer() {
    return { type: "answer", sdp: "answer-sdp" };
  }
  async setLocalDescription() {}
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescription = description;
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.candidates.push(candidate);
  }
  close() {
    this.closed = true;
  }
}

function stream(id: string, readyState = "live") {
  const track = { readyState };
  return { id, getVideoTracks: () => [track] } as unknown as MediaStream;
}

/** The last post to `path`, as the other side would receive it on its socket. */
function relayed(path: string, viewerName?: string): LiveSignal {
  const post = [...posts].reverse().find((item) => item.path.startsWith(path));
  if (!post) throw new Error(`no post to ${path}`);
  return parseLiveSignal({ ...post.body, ...(viewerName ? { viewer_name: viewerName } : {}) })!;
}

beforeEach(() => {
  posts.length = 0;
  FakePeer.instances = [];
  vi.stubGlobal("RTCPeerConnection", FakePeer);
  vi.stubGlobal("crypto", webcrypto);
  resetAttemptPolicies();
  setDeploymentProfile("SERVER_ASSISTED");
  rememberAttemptPolicy("s1", SERVER);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("live view signalling", () => {
  it("adds a resumed desktop to the existing viewer without dropping the camera", async () => {
    const camera = stream("cam");
    let screen: MediaStream | null = null;
    const responder = new LiveResponder("s1", () => ({ camera, screen, screenRequired: true }), vi.fn());
    const shares: unknown[] = [];
    const viewer = new LiveViewer("s1", { onState: vi.fn(), onStreams: (value) => shares.push(value.screenShare) });
    await viewer.start();
    await responder.handle(relayed("/sessions/s1/live/signal"));
    // The exam requires the screen, but the student has not shared it: the proctor learns why.
    expect(relayed("/me/sessions/s1/live/signal").data).toMatchObject({ camera: "cam", screen: null, screen_share: "inactive" });
    await viewer.handle(relayed("/me/sessions/s1/live/signal"));
    expect(shares.at(-1)).toBe("inactive");
    screen = stream("resumed");
    responder.refreshStreams();
    await vi.waitFor(() => expect(relayed("/me/sessions/s1/live/signal").data)
      .toMatchObject({ camera: "cam", screen: "resumed", screen_share: "active" }));
    await viewer.handle(relayed("/me/sessions/s1/live/signal"));
    expect(shares.at(-1)).toBe("active");
    expect(FakePeer.instances[0].closed).toBe(true);
    viewer.stop();
    responder.closeAll();
  });

  it("connects a proctor to the student's camera and screen and shows the viewer to the student", async () => {
    const camera = stream("cam");
    const screen = stream("scr");
    const viewers: string[][] = [];
    const responder = new LiveResponder("s1", () => ({ camera, screen, screenRequired: true }), (names) => viewers.push(names));
    const states: ViewerState[] = [];
    const shown: ViewedStreams[] = [];
    const viewer = new LiveViewer("s1", { onState: (state) => states.push(state), onStreams: (value) => shown.push(value) });

    await viewer.start();
    expect(relayed("/sessions/s1/live/signal").kind).toBe("request");
    await responder.handle(relayed("/sessions/s1/live/signal", "Проктор А"));
    expect(viewers.at(-1)).toEqual(["Проктор А"]);
    const [studentPeer] = FakePeer.instances;
    expect(studentPeer.tracks.map((item) => item.stream.id)).toEqual(["cam", "scr"]);

    // A candidate may overtake the offer: the proctor queues it until the offer is applied.
    await viewer.handle({ viewer_id: viewer.viewerId, kind: "candidate", data: { candidate: "c1" } });
    const offer = relayed("/me/sessions/s1/live/signal");
    expect(offer).toMatchObject({ kind: "offer", data: { camera: "cam", screen: "scr" } });
    await viewer.handle(offer);
    const proctorPeer = FakePeer.instances[1];
    expect(proctorPeer.candidates).toEqual([{ candidate: "c1" }]);

    proctorPeer.ontrack?.({ track: {}, streams: [{ id: "scr" }] });
    proctorPeer.ontrack?.({ track: {}, streams: [{ id: "cam" }] });
    expect(shown.at(-1)).toEqual({ camera: { id: "cam" }, screen: { id: "scr" }, screenShare: "active" });
    proctorPeer.connectionState = "connected";
    proctorPeer.onconnectionstatechange?.();
    expect(states.at(-1)).toBe("live");

    const answer = relayed("/sessions/s1/live/signal");
    expect(answer.kind).toBe("answer");
    await responder.handle(answer);
    expect(studentPeer.remoteDescription).toEqual({ type: "answer", sdp: "answer-sdp" });

    viewer.stop();
    await responder.handle(relayed("/sessions/s1/live/signal"));
    expect(studentPeer.closed).toBe(true);
    expect(viewers.at(-1)).toEqual([]);
    expect(states.at(-1)).toBe("idle");
  });

  it("answers «unavailable» without a live camera and ignores other viewers' signals", async () => {
    const responder = new LiveResponder("s1", () => ({ camera: stream("cam", "ended"), screen: null, screenRequired: true }), () => undefined);
    const states: ViewerState[] = [];
    const shares: unknown[] = [];
    const viewer = new LiveViewer("s1", { onState: (state) => states.push(state), onStreams: (value) => shares.push(value.screenShare) });
    await viewer.start();
    await responder.handle(relayed("/sessions/s1/live/signal"));
    expect(FakePeer.instances).toHaveLength(0);
    const reply = relayed("/me/sessions/s1/live/signal");
    expect(reply.kind).toBe("unavailable");

    await viewer.handle({ ...reply, viewer_id: "v-someone-else" });
    expect(states.at(-1)).toBe("connecting");
    await viewer.handle(reply);
    expect(states.at(-1)).toBe("unavailable");
    expect(shares.at(-1)).toBe("inactive");
  });

  it("tells an exam without screen sharing from an older student page that says nothing", async () => {
    const responder = new LiveResponder("s1", () => ({ camera: stream("cam"), screen: null, screenRequired: false }), () => undefined);
    const shares: unknown[] = [];
    const viewer = new LiveViewer("s1", { onState: vi.fn(), onStreams: (value) => shares.push(value.screenShare) });
    await viewer.start();
    await responder.handle(relayed("/sessions/s1/live/signal"));
    const offer = relayed("/me/sessions/s1/live/signal");
    await viewer.handle(offer);
    expect(shares.at(-1)).toBe("not_required");
    await viewer.handle({ ...offer, data: { ...offer.data, screen_share: undefined } });
    expect(shares.at(-1)).toBeNull();
    viewer.stop();
  });

  it.each([
    ["a local-only attempt", () => void rememberAttemptPolicy("local", LOCAL)],
    ["an attempt with an unknown policy", () => undefined],
    ["a local-only origin", () => setDeploymentProfile("LOCAL_ONLY")],
  ])("never opens a peer connection or signals for %s", async (_name, arrange) => {
    arrange();
    const viewers: string[][] = [];
    const responder = new LiveResponder("local", () => ({ camera: stream("cam"), screen: stream("screen"), screenRequired: true }), (names) => viewers.push(names));
    await responder.handle({ viewer_id: "v-1", kind: "request", data: null, viewer_name: "Проктор А" });
    responder.refreshStreams();
    await responder.handle({ viewer_id: "v-1", kind: "candidate", data: { candidate: "x" } });
    expect(FakePeer.instances).toHaveLength(0);
    expect(posts).toEqual([]);
    expect(viewers).toEqual([]);
  });

  it("drops the connection without signalling when the policy is lost during a view", async () => {
    const responder = new LiveResponder("s1", () => ({ camera: stream("cam"), screen: null, screenRequired: false }), () => undefined);
    await responder.handle({ viewer_id: "v-1", kind: "request", data: null, viewer_name: "Проктор А" });
    const [peer] = FakePeer.instances;
    expect(peer.closed).toBe(false);
    // The server reports another configuration for the same attempt: the policy is lost.
    rememberAttemptPolicy("s1", { ...SERVER, config_hash: "c".repeat(64) });
    posts.length = 0;
    responder.refreshStreams();
    expect(peer.closed).toBe(true);
    expect(FakePeer.instances).toHaveLength(1);
    expect(posts).toEqual([]);
  });

  it("reports no response when the student's browser stays silent", async () => {
    vi.useFakeTimers();
    const states: ViewerState[] = [];
    const viewer = new LiveViewer("s1", { onState: (state) => states.push(state), onStreams: () => undefined }, 1000);
    await viewer.start();
    vi.advanceTimersByTime(1000);
    expect(states.at(-1)).toBe("no_response");
  });

  it("rejects malformed socket payloads", () => {
    expect(parseLiveSignal(undefined)).toBeNull();
    expect(parseLiveSignal({ kind: "offer" })).toBeNull();
    expect(parseLiveSignal({ viewer_id: "v-1", kind: "stop", data: "x" })).toEqual({ viewer_id: "v-1", kind: "stop", data: null, viewer_name: undefined });
  });
});

describe("live view quality", () => {
  it("uses the light grid stream only when the proctor asks for it", async () => {
    const { parseQuality, LIVE_ENCODING } = await import("./liveView");
    expect(parseQuality({ quality: "grid" })).toBe("grid");
    expect(parseQuality({ quality: "full" })).toBe("full");
    expect(parseQuality(null)).toBe("full");
    expect(parseQuality({ quality: "4k" })).toBe("full");
    expect(LIVE_ENCODING.grid.camera.maxBitrate).toBeLessThan(LIVE_ENCODING.full.camera.maxBitrate);
    // 30 плиток стены укладываются в ~10 Мбит/с у проктора.
    const wall = 30 * (LIVE_ENCODING.grid.camera.maxBitrate + LIVE_ENCODING.grid.screen.maxBitrate);
    expect(wall).toBeLessThanOrEqual(13_000_000);
  });
});
