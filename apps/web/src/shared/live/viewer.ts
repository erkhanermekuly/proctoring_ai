/**
 * Просмотр трансляции студента в консоли проктора (ТЗ §6, §9; ADR-021).
 *
 * Проктор подключается к сокету сессии как наблюдатель и просит трансляцию `live.request`.
 * Студент отвечает offer, проктор — answer; дальше видео идёт напрямую P2P. Если за
 * `p2pTimeoutMs` соединение не установилось (или распалось), просмотр переключается на запасной
 * режим кадров и продлевает его повторным запросом — без продления студент перестаёт слать кадры.
 */
import type { LiveSocket } from './broadcaster';

export type LiveViewState = 'connecting' | 'p2p' | 'frames' | 'denied' | 'stopped';

export interface LiveViewHandlers {
  onCamera: (stream: MediaStream | null) => void;
  onScreen: (stream: MediaStream | null) => void;
  onFrame: (kind: 'camera' | 'screen', dataUrl: string) => void;
  onState: (state: LiveViewState, reason?: string) => void;
}

export interface LiveViewOptions {
  camera: boolean;
  screen: boolean;
  iceServers?: RTCIceServer[];
  p2pTimeoutMs?: number;
  framesKeepaliveMs?: number;
  createPeer?: (config: RTCConfiguration) => RTCPeerConnection;
  viewerId?: string;
}

export function newViewerId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `v-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export class LiveView {
  readonly viewerId: string;
  private pc: RTCPeerConnection | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private streamIds: Record<string, string> = {};
  private timers: Array<ReturnType<typeof setTimeout>> = [];
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: Array<() => void> = [];
  private state: LiveViewState = 'connecting';

  constructor(
    private readonly socket: LiveSocket,
    private readonly handlers: LiveViewHandlers,
    private readonly opts: LiveViewOptions,
  ) {
    this.viewerId = opts.viewerId ?? newViewerId();
  }

  /** Вызывать после auth.ok сокета сессии. */
  start(): void {
    const mine = (fn: (d: Record<string, unknown>) => void | Promise<void>) => (msg: { data: unknown }) => {
      const d = (msg.data ?? {}) as Record<string, unknown>;
      if (d.viewer_id !== this.viewerId) return;
      void fn(d);
    };
    this.unsubscribe.push(
      this.socket.on('live.offer', mine((d) => (d.from_role === 'owner' ? this.onOffer(d) : undefined))),
      this.socket.on('live.ice', mine((d) => (d.from_role === 'owner' ? this.onIce(d.candidate as RTCIceCandidateInit | null) : undefined))),
      this.socket.on('live.frame', mine((d) => {
        if (d.from_role !== 'owner' || (d.kind !== 'camera' && d.kind !== 'screen')) return;
        if (this.state !== 'frames') this.setState('frames');
        this.handlers.onFrame(d.kind, `data:image/jpeg;base64,${String(d.jpeg)}`);
      })),
      this.socket.on('live.denied', mine((d) => {
        this.setState('denied', String(d.reason ?? 'denied'));
        this.teardown();
      })),
      // сервер мог урезать запрос по политике (экран без screen monitoring) — сообщим интерфейсу
      this.socket.on('live.request', mine((d) => {
        if (d.from_role === 'observer' && d.screen_denied) this.handlers.onScreen(null);
      })),
    );
    this.request('webrtc');
    this.timers.push(setTimeout(() => {
      if (this.state === 'connecting') this.fallbackToFrames();
    }, this.opts.p2pTimeoutMs ?? 12_000));
  }

  stop(): void {
    if (this.state !== 'denied') this.socket.send('live.stop', { viewer_id: this.viewerId });
    this.teardown();
    this.setState('stopped');
  }

  get current(): LiveViewState {
    return this.state;
  }

  private setState(state: LiveViewState, reason?: string): void {
    this.state = state;
    this.handlers.onState(state, reason);
  }

  private request(mode: 'webrtc' | 'frames'): void {
    this.socket.send('live.request', { viewer_id: this.viewerId, camera: this.opts.camera, screen: this.opts.screen, mode });
  }

  private async onOffer(d: Record<string, unknown>): Promise<void> {
    if (this.state !== 'connecting' || typeof d.sdp !== 'string') return;
    this.streamIds = (d.streams as Record<string, string>) ?? {};
    const pc = (this.opts.createPeer ?? ((c) => new RTCPeerConnection(c)))({ iceServers: this.opts.iceServers ?? [] });
    this.pc = pc;
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      if (stream.id === this.streamIds.screen) this.handlers.onScreen(stream);
      else this.handlers.onCamera(stream);
    };
    pc.onicecandidate = (ev) => this.socket.send('live.ice', { viewer_id: this.viewerId, candidate: ev.candidate ? ev.candidate.toJSON() : null });
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'connected') this.setState('p2p');
      else if (pc.connectionState === 'failed') this.fallbackToFrames();
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: d.sdp });
    for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.socket.send('live.answer', { viewer_id: this.viewerId, sdp: answer.sdp });
  }

  private async onIce(candidate: RTCIceCandidateInit | null): Promise<void> {
    if (!candidate) return;
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingIce.push(candidate); // кандидаты могут обогнать offer
      return;
    }
    await this.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  private fallbackToFrames(): void {
    if (this.state === 'frames' || this.state === 'stopped' || this.state === 'denied') return;
    this.closePeer();
    this.handlers.onCamera(null);
    this.handlers.onScreen(null);
    this.setState('frames');
    this.request('frames');
    this.keepalive = setInterval(() => this.request('frames'), this.opts.framesKeepaliveMs ?? 10_000);
  }

  private closePeer(): void {
    this.pc?.close();
    this.pc = null;
    this.pendingIce = [];
  }

  private teardown(): void {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    this.unsubscribe.forEach((u) => u());
    this.unsubscribe = [];
    this.closePeer();
  }
}
