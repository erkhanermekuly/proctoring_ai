/**
 * Live view of the student's camera (and shared screen) by a proctor — WebRTC peer-to-peer.
 *
 * The video goes directly from the student's browser to the proctor's browser (DTLS-SRTP) and is
 * never sent to or stored on the server; no audio is sent. The server only relays signalling:
 * the proctor posts `request/answer/candidate/stop` (POST /sessions/{id}/live/signal), the student
 * posts `offer/candidate/stop/unavailable` (POST /me/sessions/{id}/live/signal); each side receives
 * the other side's messages as `live.signal` on its session WebSocket.
 *
 * The student is the offerer: on a proctor's `request` it adds the tracks proctoring already has
 * open (camera, screen) — no second getUserMedia — and sends an offer that labels which stream is
 * the camera and which the screen.
 */
import { api } from "../api";

export type LiveKind = "request" | "answer" | "candidate" | "stop" | "offer" | "unavailable";

export interface LiveSignal {
  viewer_id: string;
  kind: LiveKind;
  data?: Record<string, unknown> | null;
  viewer_name?: string;
}

interface LiveConfig {
  enabled: boolean;
  ice_servers: RTCIceServer[];
}

/** `live.signal` payload of a session WebSocket message, or null. */
export function parseLiveSignal(payload: Record<string, unknown> | undefined): LiveSignal | null {
  if (!payload || typeof payload.viewer_id !== "string" || typeof payload.kind !== "string") return null;
  return {
    viewer_id: payload.viewer_id,
    kind: payload.kind as LiveKind,
    data: payload.data && typeof payload.data === "object" ? (payload.data as Record<string, unknown>) : null,
    viewer_name: typeof payload.viewer_name === "string" ? payload.viewer_name : undefined,
  };
}

export function newViewerId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `v-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function liveSupported(): boolean {
  return typeof RTCPeerConnection === "function";
}

let configPromise: Promise<LiveConfig> | null = null;

function liveConfig(): Promise<LiveConfig> {
  configPromise ??= api<LiveConfig>("/live/config").catch((cause: unknown) => {
    configPromise = null;
    throw cause;
  });
  return configPromise;
}

function post(path: string, body: Omit<LiveSignal, "viewer_name">): Promise<unknown> {
  return api(path, { method: "POST", body: JSON.stringify(body) });
}

function candidateJson(candidate: RTCIceCandidate): Record<string, unknown> {
  return candidate.toJSON() as unknown as Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// Student side
// ---------------------------------------------------------------------------------------------

export interface LiveStreams {
  camera: MediaStream | null;
  screen: MediaStream | null;
}

/** Answers proctors' requests with the student's camera/screen; one connection per viewer. */
export class LiveResponder {
  private readonly peers = new Map<string, { pc: RTCPeerConnection; name: string; pending: RTCIceCandidateInit[] }>();

  constructor(
    private readonly sessionId: string,
    private readonly getStreams: () => LiveStreams,
    private readonly onViewers: (names: string[]) => void,
  ) {}

  async handle(signal: LiveSignal): Promise<void> {
    const peer = this.peers.get(signal.viewer_id);
    if (signal.kind === "request") await this.start(signal.viewer_id, signal.viewer_name ?? "");
    else if (signal.kind === "answer" && peer && signal.data) {
      await peer.pc.setRemoteDescription({ type: "answer", sdp: String(signal.data.sdp ?? "") });
      // Candidates travel in separate requests and may arrive before the answer.
      for (const candidate of peer.pending.splice(0)) await peer.pc.addIceCandidate(candidate).catch(() => undefined);
    } else if (signal.kind === "candidate" && peer && signal.data) {
      const candidate = signal.data as RTCIceCandidateInit;
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(candidate).catch(() => undefined);
      else peer.pending.push(candidate);
    } else if (signal.kind === "stop") this.close(signal.viewer_id);
  }

  closeAll(): void {
    for (const viewer of [...this.peers.keys()]) this.close(viewer, true);
  }

  private send(body: Omit<LiveSignal, "viewer_name">): Promise<unknown> {
    return post(`/me/sessions/${encodeURIComponent(this.sessionId)}/live/signal`, body).catch(() => undefined);
  }

  private async start(viewerId: string, name: string): Promise<void> {
    this.close(viewerId);
    const { camera, screen } = this.getStreams();
    const cameraTracks = camera?.getVideoTracks().filter((track) => track.readyState === "live") ?? [];
    const screenTracks = screen?.getVideoTracks().filter((track) => track.readyState === "live") ?? [];
    if (!liveSupported() || (cameraTracks.length === 0 && screenTracks.length === 0)) {
      await this.send({ viewer_id: viewerId, kind: "unavailable" });
      return;
    }
    const config = await liveConfig().catch(() => ({ enabled: true, ice_servers: [] as RTCIceServer[] }));
    const pc = new RTCPeerConnection({ iceServers: config.ice_servers });
    this.peers.set(viewerId, { pc, name, pending: [] });
    this.notify();
    for (const track of cameraTracks) pc.addTrack(track, camera!);
    for (const track of screenTracks) pc.addTrack(track, screen!);
    pc.onicecandidate = (event) => {
      if (event.candidate) void this.send({ viewer_id: viewerId, kind: "candidate", data: candidateJson(event.candidate) });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.close(viewerId);
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.send({
      viewer_id: viewerId,
      kind: "offer",
      data: {
        type: offer.type,
        sdp: offer.sdp ?? "",
        camera: cameraTracks.length > 0 ? camera!.id : null,
        screen: screenTracks.length > 0 ? screen!.id : null,
      },
    });
  }

  private close(viewerId: string, notifyViewer = false): void {
    const peer = this.peers.get(viewerId);
    if (!peer) return;
    this.peers.delete(viewerId);
    // Only the connection is closed: the tracks belong to proctoring and keep running.
    peer.pc.onconnectionstatechange = null;
    peer.pc.close();
    if (notifyViewer) void this.send({ viewer_id: viewerId, kind: "stop" });
    this.notify();
  }

  private notify(): void {
    this.onViewers([...this.peers.values()].map((peer) => peer.name).filter(Boolean));
  }
}

// ---------------------------------------------------------------------------------------------
// Proctor side
// ---------------------------------------------------------------------------------------------

export type ViewerState = "idle" | "connecting" | "live" | "unavailable" | "no_response" | "failed" | "ended";

export interface ViewerCallbacks {
  onState: (state: ViewerState) => void;
  onStreams: (streams: { camera: MediaStream | null; screen: MediaStream | null }) => void;
}

/** A proctor's view of one attempt: request → offer from the student → answer → video. */
export class LiveViewer {
  readonly viewerId = newViewerId();
  private pc: RTCPeerConnection | null = null;
  private iceServers: RTCIceServer[] = [];
  private pending: RTCIceCandidateInit[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private labels: { camera: string | null; screen: string | null } = { camera: null, screen: null };
  private streams: { camera: MediaStream | null; screen: MediaStream | null } = { camera: null, screen: null };

  constructor(
    private readonly sessionId: string,
    private readonly callbacks: ViewerCallbacks,
    private readonly responseTimeoutMs = 15_000,
  ) {}

  async start(): Promise<void> {
    this.reset();
    this.callbacks.onState("connecting");
    const config = await post(this.path(), { viewer_id: this.viewerId, kind: "request" });
    this.iceServers = (config as LiveConfig | undefined)?.ice_servers ?? [];
    this.timer = setTimeout(() => {
      if (!this.pc) this.callbacks.onState("no_response");
    }, this.responseTimeoutMs);
  }

  async handle(signal: LiveSignal): Promise<void> {
    if (signal.viewer_id !== this.viewerId) return;
    if (signal.kind === "unavailable") {
      this.clearTimer();
      this.callbacks.onState("unavailable");
    } else if (signal.kind === "offer" && signal.data) {
      await this.accept(signal.data);
    } else if (signal.kind === "candidate" && signal.data) {
      const candidate = signal.data as RTCIceCandidateInit;
      if (this.pc?.remoteDescription) await this.pc.addIceCandidate(candidate).catch(() => undefined);
      else this.pending.push(candidate);
    } else if (signal.kind === "stop") {
      this.reset();
      this.callbacks.onState("ended");
    }
  }

  stop(): void {
    if (this.pc || this.timer) void post(this.path(), { viewer_id: this.viewerId, kind: "stop" }).catch(() => undefined);
    this.reset();
    this.callbacks.onState("idle");
  }

  private path(): string {
    return `/sessions/${encodeURIComponent(this.sessionId)}/live/signal`;
  }

  private async accept(data: Record<string, unknown>): Promise<void> {
    this.clearTimer();
    this.pc?.close();
    this.labels = {
      camera: typeof data.camera === "string" ? data.camera : null,
      screen: typeof data.screen === "string" ? data.screen : null,
    };
    this.streams = { camera: null, screen: null };
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;
    pc.ontrack = (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      const kind = stream.id === this.labels.screen ? "screen" : stream.id === this.labels.camera || !this.streams.camera ? "camera" : "screen";
      this.streams = { ...this.streams, [kind]: stream };
      this.callbacks.onStreams(this.streams);
    };
    pc.onicecandidate = (event) => {
      if (event.candidate) void post(this.path(), { viewer_id: this.viewerId, kind: "candidate", data: candidateJson(event.candidate) }).catch(() => undefined);
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      if (pc.connectionState === "connected") this.callbacks.onState("live");
      else if (pc.connectionState === "failed") this.callbacks.onState("failed");
      else if (pc.connectionState === "disconnected") this.callbacks.onState("connecting");
    };
    await pc.setRemoteDescription({ type: "offer", sdp: String(data.sdp ?? "") });
    for (const candidate of this.pending.splice(0)) await pc.addIceCandidate(candidate).catch(() => undefined);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await post(this.path(), { viewer_id: this.viewerId, kind: "answer", data: { type: answer.type, sdp: answer.sdp ?? "" } });
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private reset(): void {
    this.clearTimer();
    this.pending = [];
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.close();
    }
    this.pc = null;
    this.streams = { camera: null, screen: null };
    this.callbacks.onStreams(this.streams);
  }
}
