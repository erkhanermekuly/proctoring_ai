/**
 * Трансляция студента для live-наблюдения проктора (ТЗ §6, §9; ADR-021).
 *
 * Видео идёт напрямую браузер → браузер (WebRTC P2P) и только пока проктор держит окно просмотра
 * открытым: трансляция начинается по его запросу `live.request` и заканчивается по `live.stop`
 * (или когда сервер сообщает, что сокет проктора закрылся). Сервер лишь пересылает сигнальные
 * сообщения и уже проверил роль и политику; здесь дополнительно проверяется, что запрос пришёл
 * от наблюдателя, и отдаётся только то, что разрешено.
 *
 * Если прямое соединение не установилось (сеть кампуса режет UDP, нет TURN), проктор просит
 * запасной режим `frames`: раз в секунду уходит сжатый JPEG через тот же сокет. Кадры не сохраняются.
 *
 * Студент всегда видит, кто сейчас наблюдает (onViewers) — скрытого наблюдения нет (ТЗ §3).
 */

export interface LiveSocket {
  send(type: string, data: unknown): boolean;
  on(type: string, handler: (msg: { type: string; data: unknown }) => void): () => void;
}

export interface LiveStreams {
  camera: MediaStream | null;
  screen: MediaStream | null;
}

export interface ActiveViewer {
  viewerId: string;
  name: string;
  camera: boolean;
  screen: boolean;
  mode: 'webrtc' | 'frames';
}

interface RequestData {
  viewer_id: string;
  from_role?: string;
  viewer_name?: string;
  camera?: boolean;
  screen?: boolean;
  mode?: 'webrtc' | 'frames';
}

interface ViewerState {
  info: ActiveViewer;
  pc: RTCPeerConnection | null;
  frameTimer: ReturnType<typeof setInterval> | null;
  lastRequestAt: number;
}

export interface BroadcasterOptions {
  iceServers?: RTCIceServer[];
  /** Интервал кадров запасного режима, мс. */
  frameIntervalMs?: number;
  /** Без повторного запроса дольше этого — наблюдатель в режиме кадров считается ушедшим. */
  framesKeepaliveMs?: number;
  now?: () => number;
  createPeer?: (config: RTCConfiguration) => RTCPeerConnection;
  grabFrame?: (stream: MediaStream, maxWidth: number) => Promise<string | null>;
}

const CAMERA_FRAME_WIDTH = 320;
const SCREEN_FRAME_WIDTH = 640;

/** Кадр потока в JPEG (base64 без префикса) через скрытый <video> и canvas. */
export async function grabJpegFrame(stream: MediaStream, maxWidth: number): Promise<string | null> {
  const track = stream.getVideoTracks()[0];
  if (!track || track.readyState !== 'live' || typeof document === 'undefined') return null;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    await video.play();
    if (!video.videoWidth) await new Promise((r) => setTimeout(r, 120));
    const scale = Math.min(1, maxWidth / (video.videoWidth || maxWidth));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((video.videoWidth || maxWidth) * scale));
    canvas.height = Math.max(1, Math.round((video.videoHeight || maxWidth * 0.75) * scale));
    canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.6);
    return url.slice(url.indexOf(',') + 1);
  } catch {
    return null;
  } finally {
    video.pause();
    video.srcObject = null;
  }
}

export class LiveBroadcaster {
  private viewers = new Map<string, ViewerState>();
  private unsubscribe: Array<() => void> = [];
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly socket: LiveSocket,
    private readonly getStreams: () => LiveStreams,
    private readonly onViewers: (viewers: ActiveViewer[]) => void,
    private readonly opts: BroadcasterOptions = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
  }

  attach(): void {
    const on = (type: string, fn: (data: Record<string, unknown>) => void | Promise<void>) =>
      this.unsubscribe.push(
        this.socket.on(type, (msg) => {
          const data = (msg.data ?? {}) as Record<string, unknown>;
          // свои же сообщения (offer/ice) возвращаются эхом из канала сессии — отвечаем только наблюдателю и серверу
          if (data.from_role !== 'observer' && data.from_role !== 'server') return;
          void fn(data);
        }),
      );
    on('live.request', (d) => this.onRequest(d as unknown as RequestData));
    on('live.answer', (d) => this.onAnswer(String(d.viewer_id), String(d.sdp ?? '')));
    on('live.ice', (d) => this.onIce(String(d.viewer_id), d.candidate as RTCIceCandidateInit | null));
    on('live.stop', (d) => this.drop(String(d.viewer_id)));
    const keepalive = this.opts.framesKeepaliveMs ?? 25_000;
    this.keepaliveTimer = setInterval(() => {
      for (const [id, v] of this.viewers) if (v.info.mode === 'frames' && this.now() - v.lastRequestAt > keepalive) this.drop(id);
    }, 5_000);
  }

  detach(): void {
    this.unsubscribe.forEach((u) => u());
    this.unsubscribe = [];
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    for (const id of [...this.viewers.keys()]) this.drop(id, false);
    this.emit();
  }

  get active(): ActiveViewer[] {
    return [...this.viewers.values()].map((v) => v.info);
  }

  private emit(): void {
    this.onViewers(this.active);
  }

  private async onRequest(d: RequestData): Promise<void> {
    if (d.from_role !== 'observer' || !d.viewer_id) return;
    const streams = this.getStreams();
    const wantCamera = d.camera !== false && !!streams.camera;
    const wantScreen = !!d.screen && !!streams.screen;
    if (!wantCamera && !wantScreen) {
      this.socket.send('live.denied', { viewer_id: d.viewer_id, reason: 'no_media' });
      return;
    }
    const mode = d.mode === 'frames' ? 'frames' : 'webrtc';
    const existing = this.viewers.get(d.viewer_id);
    if (existing) {
      existing.lastRequestAt = this.now();
      if (existing.info.mode === mode) return; // повтор запроса в режиме кадров — это keepalive
      this.drop(d.viewer_id, false);
    }
    const state: ViewerState = {
      info: { viewerId: d.viewer_id, name: d.viewer_name || '', camera: wantCamera, screen: wantScreen, mode },
      pc: null,
      frameTimer: null,
      lastRequestAt: this.now(),
    };
    this.viewers.set(d.viewer_id, state);
    this.emit();
    if (mode === 'frames') this.startFrames(state, streams);
    else await this.startPeer(state, streams);
  }

  private async startPeer(state: ViewerState, streams: LiveStreams): Promise<void> {
    const viewerId = state.info.viewerId;
    const pc = (this.opts.createPeer ?? ((c) => new RTCPeerConnection(c)))({ iceServers: this.opts.iceServers ?? [] });
    state.pc = pc;
    const ids: Record<string, string> = {};
    if (state.info.camera && streams.camera) {
      streams.camera.getVideoTracks().forEach((t) => pc.addTrack(t, streams.camera!));
      ids.camera = streams.camera.id;
    }
    if (state.info.screen && streams.screen) {
      streams.screen.getVideoTracks().forEach((t) => pc.addTrack(t, streams.screen!));
      ids.screen = streams.screen.id;
    }
    pc.onicecandidate = (ev) => this.socket.send('live.ice', { viewer_id: viewerId, candidate: ev.candidate ? ev.candidate.toJSON() : null });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        // проктор сам переключится на кадры; студенту незачем держать мёртвое соединение
        if (this.viewers.get(viewerId)?.pc === pc) this.drop(viewerId);
      }
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.socket.send('live.offer', { viewer_id: viewerId, sdp: offer.sdp, streams: ids });
  }

  private startFrames(state: ViewerState, streams: LiveStreams): void {
    const grab = this.opts.grabFrame ?? grabJpegFrame;
    const interval = this.opts.frameIntervalMs ?? 1_000;
    let tick = 0;
    const send = async () => {
      tick++;
      if (state.info.camera && streams.camera) {
        const jpeg = await grab(streams.camera, CAMERA_FRAME_WIDTH);
        if (jpeg) this.socket.send('live.frame', { viewer_id: state.info.viewerId, kind: 'camera', jpeg });
      }
      // экран — вдвое реже: он крупнее, а меняется медленнее
      if (state.info.screen && streams.screen && tick % 2 === 1) {
        const jpeg = await grab(streams.screen, SCREEN_FRAME_WIDTH);
        if (jpeg) this.socket.send('live.frame', { viewer_id: state.info.viewerId, kind: 'screen', jpeg });
      }
    };
    void send();
    state.frameTimer = setInterval(() => void send(), interval);
  }

  private async onAnswer(viewerId: string, sdp: string): Promise<void> {
    const pc = this.viewers.get(viewerId)?.pc;
    if (!pc || !sdp || pc.signalingState !== 'have-local-offer') return;
    await pc.setRemoteDescription({ type: 'answer', sdp });
  }

  private async onIce(viewerId: string, candidate: RTCIceCandidateInit | null): Promise<void> {
    const pc = this.viewers.get(viewerId)?.pc;
    if (!pc || !candidate) return;
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      /* кандидат мог прийти раньше answer или устареть — ICE обойдётся остальными */
    }
  }

  private drop(viewerId: string, notify = true): void {
    const v = this.viewers.get(viewerId);
    if (!v) return;
    if (v.frameTimer) clearInterval(v.frameTimer);
    // треки не останавливаем: это те же камера и экран, что нужны экзамену
    v.pc?.getSenders().forEach((s) => {
      try {
        v.pc?.removeTrack(s);
      } catch {
        /* соединение уже закрыто */
      }
    });
    v.pc?.close();
    this.viewers.delete(viewerId);
    if (notify) this.emit();
  }
}
