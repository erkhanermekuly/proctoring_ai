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
 * the camera and which the screen. `screen_share` in the offer says why there is no screen, so the
 * proctor can tell a student who stopped sharing from an exam that never asked for it.
 */
import { api } from "../api";
import { isServerAssisted } from "../proctoring/sessionPolicy";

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

/**
 * Качество живого потока: «grid» — плитка видеостены (до 30 студентов на экране проктора),
 * «full» — развёрнутый просмотр одного студента. Ограничения задаёт отправитель (браузер
 * студента), чтобы стена из 30 плиток не забивала канал ни ему, ни проктору.
 */
export type LiveQuality = "grid" | "full";

interface EncodingCap {
  maxBitrate: number;
  scaleResolutionDownBy: number;
  maxFramerate: number;
}

export const LIVE_ENCODING: Record<LiveQuality, { camera: EncodingCap; screen: EncodingCap }> = {
  grid: { camera: { maxBitrate: 180_000, scaleResolutionDownBy: 2, maxFramerate: 12 }, screen: { maxBitrate: 250_000, scaleResolutionDownBy: 2.5, maxFramerate: 5 } },
  full: { camera: { maxBitrate: 900_000, scaleResolutionDownBy: 1, maxFramerate: 24 }, screen: { maxBitrate: 1_500_000, scaleResolutionDownBy: 1, maxFramerate: 10 } },
};

export function parseQuality(data: Record<string, unknown> | null | undefined): LiveQuality {
  return data?.quality === "grid" ? "grid" : "full";
}

async function capSender(sender: RTCRtpSender, cap: EncodingCap): Promise<void> {
  try {
    const parameters = sender.getParameters();
    const encodings = parameters.encodings?.length ? parameters.encodings : [{}];
    parameters.encodings = encodings.map((encoding) => ({ ...encoding, ...cap }));
    await sender.setParameters(parameters);
  } catch {
    /* браузер не поддерживает ограничения — поток идёт как есть */
  }
}

/**
 * Показывает ли студент монитор: `active` — показывает, `inactive` — экзамен этого требует, но показ
 * остановлен или не возобновлён после перезагрузки, `not_required` — экзамен экрана не требует.
 */
const SCREEN_SHARES = ["active", "inactive", "not_required"] as const;
export type ScreenShare = (typeof SCREEN_SHARES)[number];

export interface LiveStreams {
  camera: MediaStream | null;
  screen: MediaStream | null;
  /** Экзамен требует показа экрана: без монитора проверяющий увидит причину, а не пустое место. */
  screenRequired: boolean;
}

/** Answers proctors' requests with the student's camera/screen; one connection per viewer. */
export class LiveResponder {
  private readonly requests = new Map<string, symbol>();
  private readonly peers = new Map<string, { pc: RTCPeerConnection; name: string; quality: LiveQuality; pending: RTCIceCandidateInit[] }>();

  constructor(
    private readonly sessionId: string,
    private readonly getStreams: () => LiveStreams,
    private readonly onViewers: (names: string[]) => void,
  ) {}

  async handle(signal: LiveSignal): Promise<void> {
    // LOCAL_ONLY или неизвестная политика: WebRTC не запускается и сигналы не отправляются.
    if (!isServerAssisted(this.sessionId)) {
      this.closeAll(false);
      return;
    }
    const peer = this.peers.get(signal.viewer_id);
    if (signal.kind === "request") await this.start(signal.viewer_id, signal.viewer_name ?? "", parseQuality(signal.data));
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

  // Only existing, authorized viewers receive a replacement offer.
  refreshStreams(): void {
    if (!isServerAssisted(this.sessionId)) {
      this.closeAll(false);
      return;
    }
    for (const [id, peer] of [...this.peers]) {
      void this.start(id, peer.name, peer.quality).catch(() => this.close(id, true));
    }
  }

  closeAll(notifyViewers = true): void {
    this.requests.clear();
    for (const viewer of [...this.peers.keys()]) this.close(viewer, notifyViewers);
  }

  private send(body: Omit<LiveSignal, "viewer_name">): Promise<unknown> {
    return post(`/me/sessions/${encodeURIComponent(this.sessionId)}/live/signal`, body).catch(() => undefined);
  }

  private async start(viewerId: string, name: string, quality: LiveQuality): Promise<void> {
    const request = Symbol();
    this.requests.set(viewerId, request);
    const config = await liveConfig().catch(() => ({ enabled: true, ice_servers: [] as RTCIceServer[] }));
    if (this.requests.get(viewerId) !== request || !isServerAssisted(this.sessionId)) return;
    this.close(viewerId);
    const { camera, screen, screenRequired } = this.getStreams();
    const cameraTracks = camera?.getVideoTracks().filter((track) => track.readyState === "live") ?? [];
    const screenTracks = screen?.getVideoTracks().filter((track) => track.readyState === "live") ?? [];
    const screenShare: ScreenShare = screenTracks.length > 0 ? "active" : screenRequired ? "inactive" : "not_required";
    if (!liveSupported() || (cameraTracks.length === 0 && screenTracks.length === 0)) {
      await this.send({ viewer_id: viewerId, kind: "unavailable", data: { screen_share: screenShare } });
      return;
    }
    const pc = new RTCPeerConnection({ iceServers: config.ice_servers });
    this.peers.set(viewerId, { pc, name, quality, pending: [] });
    this.notify();
    const caps = LIVE_ENCODING[quality];
    const senders: Array<[RTCRtpSender, EncodingCap]> = [
      ...cameraTracks.map((track) => [pc.addTrack(track, camera!), caps.camera] as [RTCRtpSender, EncodingCap]),
      ...screenTracks.map((track) => [pc.addTrack(track, screen!), caps.screen] as [RTCRtpSender, EncodingCap]),
    ];
    pc.onicecandidate = (event) => {
      if (event.candidate) void this.send({ viewer_id: viewerId, kind: "candidate", data: candidateJson(event.candidate) });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.close(viewerId);
    };
    let offer: RTCSessionDescriptionInit;
    try {
      offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
    } catch (error) {
      if (this.peers.get(viewerId)?.pc !== pc) return;
      throw error;
    }
    if (this.peers.get(viewerId)?.pc !== pc) return;
    // Ограничения применяются после согласования кодеков (до этого параметры отправителя пусты).
    for (const [sender, cap] of senders) void capSender(sender, cap);
    await this.send({
      viewer_id: viewerId,
      kind: "offer",
      data: {
        type: offer.type,
        sdp: offer.sdp ?? "",
        camera: cameraTracks.length > 0 ? camera!.id : null,
        screen: screenTracks.length > 0 ? screen!.id : null,
        screen_share: screenShare,
      },
    });
  }

  private close(viewerId: string, notifyViewer = false): void {
    this.requests.delete(viewerId);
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

export interface ViewedStreams {
  camera: MediaStream | null;
  screen: MediaStream | null;
  /** null — браузер студента ещё не ответил или его страница старой версии. */
  screenShare: ScreenShare | null;
}

export const NO_STREAMS: ViewedStreams = { camera: null, screen: null, screenShare: null };

function parseScreenShare(data: Record<string, unknown> | null | undefined): ScreenShare | null {
  return SCREEN_SHARES.find((item) => item === data?.screen_share) ?? null;
}

export interface ViewerCallbacks {
  onState: (state: ViewerState) => void;
  onStreams: (streams: ViewedStreams) => void;
}

/** A proctor's view of one attempt: request → offer from the student → answer → video. */
export class LiveViewer {
  readonly viewerId = newViewerId();
  private pc: RTCPeerConnection | null = null;
  private iceServers: RTCIceServer[] = [];
  private pending: RTCIceCandidateInit[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private labels: { camera: string | null; screen: string | null } = { camera: null, screen: null };
  private streams: ViewedStreams = NO_STREAMS;

  constructor(
    private readonly sessionId: string,
    private readonly callbacks: ViewerCallbacks,
    private readonly responseTimeoutMs = 15_000,
  ) {}

  async start(quality: LiveQuality = "full"): Promise<void> {
    this.reset();
    this.callbacks.onState("connecting");
    const config = await post(this.path(), { viewer_id: this.viewerId, kind: "request", data: { quality } });
    this.iceServers = (config as LiveConfig | undefined)?.ice_servers ?? [];
    this.timer = setTimeout(() => {
      if (!this.pc) this.callbacks.onState("no_response");
    }, this.responseTimeoutMs);
  }

  async handle(signal: LiveSignal): Promise<void> {
    if (signal.viewer_id !== this.viewerId) return;
    if (signal.kind === "unavailable") {
      this.clearTimer();
      this.streams = { ...NO_STREAMS, screenShare: parseScreenShare(signal.data) };
      this.callbacks.onStreams(this.streams);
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
    // A replacement offer (the student stopped or resumed sharing) reconnects both videos.
    this.callbacks.onState("connecting");
    this.labels = {
      camera: typeof data.camera === "string" ? data.camera : null,
      screen: typeof data.screen === "string" ? data.screen : null,
    };
    this.streams = { ...NO_STREAMS, screenShare: parseScreenShare(data) };
    this.callbacks.onStreams(this.streams);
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
    this.streams = NO_STREAMS;
    this.callbacks.onStreams(this.streams);
  }
}
