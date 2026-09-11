import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LiveBroadcaster, type ActiveViewer, type LiveSocket } from '../broadcaster';
import { LiveView, type LiveViewState } from '../viewer';

/** Сокет сессии: send записывает, emit имитирует сообщение из канала. */
class FakeSocket implements LiveSocket {
  sent: { type: string; data: Record<string, unknown> }[] = [];
  private handlers = new Map<string, Set<(m: { type: string; data: unknown }) => void>>();
  send(type: string, data: unknown): boolean {
    this.sent.push({ type, data: data as Record<string, unknown> });
    return true;
  }
  on(type: string, handler: (m: { type: string; data: unknown }) => void): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(handler);
    return () => this.handlers.get(type)?.delete(handler);
  }
  emit(type: string, data: Record<string, unknown>): void {
    this.handlers.get(type)?.forEach((h) => h({ type, data }));
  }
  last(type: string) {
    return [...this.sent].reverse().find((m) => m.type === type)?.data;
  }
}

class FakePeer {
  static all: FakePeer[] = [];
  tracks: unknown[] = [];
  closed = false;
  signalingState = 'stable';
  connectionState = 'new';
  remoteDescription: unknown = null;
  onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((ev: { track: unknown; streams: { id: string }[] }) => void) | null = null;
  added: unknown[] = [];
  constructor() {
    FakePeer.all.push(this);
  }
  addTrack(track: unknown) {
    this.tracks.push(track);
    return {};
  }
  getSenders() {
    return this.tracks.map(() => ({}));
  }
  removeTrack() {}
  async createOffer() {
    return { type: 'offer', sdp: 'offer-sdp' };
  }
  async createAnswer() {
    return { type: 'answer', sdp: 'answer-sdp' };
  }
  async setLocalDescription(d: { type: string }) {
    if (d.type === 'offer') this.signalingState = 'have-local-offer';
  }
  async setRemoteDescription(d: unknown) {
    this.remoteDescription = d;
    this.signalingState = 'stable';
  }
  async addIceCandidate(c: unknown) {
    this.added.push(c);
  }
  close() {
    this.closed = true;
  }
  setConnection(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

const track = { kind: 'video', readyState: 'live' };
const stream = (id: string) => ({ id, getVideoTracks: () => [track] }) as unknown as MediaStream;
const createPeer = () => new FakePeer() as unknown as RTCPeerConnection;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('LiveBroadcaster — трансляция студента', () => {
  beforeEach(() => {
    FakePeer.all = [];
  });

  it('отвечает только наблюдателю: собственное эхо и запросы от студента игнорируются', async () => {
    const socket = new FakeSocket();
    const b = new LiveBroadcaster(socket, () => ({ camera: stream('cam'), screen: null }), vi.fn(), { createPeer });
    b.attach();
    socket.emit('live.request', { viewer_id: 'v-aaaaaaaa', from_role: 'owner' });
    socket.emit('live.offer', { viewer_id: 'v-aaaaaaaa', from_role: 'owner', sdp: 'x' });
    await flush();
    expect(socket.sent).toHaveLength(0);
    expect(FakePeer.all).toHaveLength(0);
    b.detach();
  });

  it('по запросу проктора отдаёт камеру по WebRTC и показывает студенту, кто смотрит', async () => {
    const socket = new FakeSocket();
    const onViewers = vi.fn<(v: ActiveViewer[]) => void>();
    const b = new LiveBroadcaster(socket, () => ({ camera: stream('cam'), screen: null }), onViewers, { createPeer });
    b.attach();
    socket.emit('live.request', { viewer_id: 'v-aaaaaaaa', from_role: 'observer', viewer_name: 'Дмитрий Ким', camera: true, screen: true });
    await flush();
    const offer = socket.last('live.offer')!;
    expect(offer).toMatchObject({ viewer_id: 'v-aaaaaaaa', sdp: 'offer-sdp', streams: { camera: 'cam' } });
    // экрана у студента нет — отдаём только камеру
    expect((offer.streams as Record<string, string>).screen).toBeUndefined();
    expect(onViewers).toHaveBeenLastCalledWith([{ viewerId: 'v-aaaaaaaa', name: 'Дмитрий Ким', camera: true, screen: false, mode: 'webrtc' }]);

    socket.emit('live.answer', { viewer_id: 'v-aaaaaaaa', from_role: 'observer', sdp: 'answer-sdp' });
    socket.emit('live.ice', { viewer_id: 'v-aaaaaaaa', from_role: 'observer', candidate: { candidate: 'c1' } });
    await flush();
    const pc = FakePeer.all[0]!;
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'answer-sdp' });
    expect(pc.added).toEqual([{ candidate: 'c1' }]);

    // сервер сообщил, что вкладка проктора закрыта — соединение закрыто, индикатор погас
    socket.emit('live.stop', { viewer_id: 'v-aaaaaaaa', from_role: 'server' });
    expect(pc.closed).toBe(true);
    expect(onViewers).toHaveBeenLastCalledWith([]);
    b.detach();
  });

  it('без камеры и экрана — честный отказ, а не пустая трансляция', async () => {
    const socket = new FakeSocket();
    const b = new LiveBroadcaster(socket, () => ({ camera: null, screen: null }), vi.fn(), { createPeer });
    b.attach();
    socket.emit('live.request', { viewer_id: 'v-aaaaaaaa', from_role: 'observer' });
    await flush();
    expect(socket.last('live.denied')).toEqual({ viewer_id: 'v-aaaaaaaa', reason: 'no_media' });
    b.detach();
  });

  describe('запасной режим кадров', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('шлёт кадры, экран — вдвое реже; без продления запроса наблюдатель отпадает', async () => {
      const socket = new FakeSocket();
      let now = 0;
      const onViewers = vi.fn<(v: ActiveViewer[]) => void>();
      const grabFrame = vi.fn(async () => 'JPEG');
      const b = new LiveBroadcaster(socket, () => ({ camera: stream('cam'), screen: stream('scr') }), onViewers, { grabFrame, now: () => now, frameIntervalMs: 1000, framesKeepaliveMs: 25_000 });
      b.attach();
      socket.emit('live.request', { viewer_id: 'v-bbbbbbbb', from_role: 'observer', camera: true, screen: true, mode: 'frames' });
      await vi.advanceTimersByTimeAsync(3_100);
      const frames = socket.sent.filter((m) => m.type === 'live.frame').map((m) => m.data.kind);
      expect(frames.filter((k) => k === 'camera').length).toBe(4);
      expect(frames.filter((k) => k === 'screen').length).toBe(2);

      now = 30_000;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onViewers).toHaveBeenLastCalledWith([]);
      const count = socket.sent.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(socket.sent.length).toBe(count); // кадры больше не уходят
      b.detach();
    });
  });
});

describe('LiveView — просмотр у проктора', () => {
  beforeEach(() => {
    FakePeer.all = [];
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  function view(socket: FakeSocket, screen = true) {
    const handlers = { onCamera: vi.fn(), onScreen: vi.fn(), onFrame: vi.fn(), onState: vi.fn<(s: LiveViewState, r?: string) => void>() };
    const v = new LiveView(socket, handlers, { camera: true, screen, createPeer, viewerId: 'v-cccccccc', p2pTimeoutMs: 12_000, framesKeepaliveMs: 10_000 });
    return { v, handlers };
  }

  it('запрашивает трансляцию, отвечает на offer и раскладывает потоки по камере и экрану', async () => {
    const socket = new FakeSocket();
    const { v, handlers } = view(socket);
    v.start();
    expect(socket.last('live.request')).toEqual({ viewer_id: 'v-cccccccc', camera: true, screen: true, mode: 'webrtc' });

    // кандидат обогнал offer — не теряется
    socket.emit('live.ice', { viewer_id: 'v-cccccccc', from_role: 'owner', candidate: { candidate: 'early' } });
    socket.emit('live.offer', { viewer_id: 'v-cccccccc', from_role: 'owner', sdp: 'offer-sdp', streams: { camera: 'cam', screen: 'scr' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.last('live.answer')).toEqual({ viewer_id: 'v-cccccccc', sdp: 'answer-sdp' });
    const pc = FakePeer.all[0]!;
    expect(pc.added).toEqual([{ candidate: 'early' }]);

    pc.ontrack?.({ track, streams: [{ id: 'scr' }] });
    pc.ontrack?.({ track, streams: [{ id: 'cam' }] });
    expect(handlers.onScreen).toHaveBeenCalledWith({ id: 'scr' });
    expect(handlers.onCamera).toHaveBeenCalledWith({ id: 'cam' });
    pc.setConnection('connected');
    expect(v.current).toBe('p2p');

    // чужие просмотры нас не касаются
    socket.emit('live.frame', { viewer_id: 'v-other000', from_role: 'owner', kind: 'camera', jpeg: 'X' });
    expect(handlers.onFrame).not.toHaveBeenCalled();
    v.stop();
    expect(socket.last('live.stop')).toEqual({ viewer_id: 'v-cccccccc' });
    expect(pc.closed).toBe(true);
  });

  it('если P2P не поднялся — переходит на кадры и продлевает запрос', async () => {
    const socket = new FakeSocket();
    const { v, handlers } = view(socket);
    v.start();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(v.current).toBe('frames');
    expect(socket.last('live.request')).toMatchObject({ mode: 'frames' });
    const requests = () => socket.sent.filter((m) => m.type === 'live.request').length;
    const before = requests();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests()).toBe(before + 2); // keepalive каждые 10 с

    socket.emit('live.frame', { viewer_id: 'v-cccccccc', from_role: 'owner', kind: 'camera', jpeg: 'QUJD' });
    expect(handlers.onFrame).toHaveBeenCalledWith('camera', 'data:image/jpeg;base64,QUJD');
    v.stop();
  });

  it('отказ политики — просмотр закрывается, лишний stop не отправляется', () => {
    const socket = new FakeSocket();
    const { v, handlers } = view(socket, false);
    v.start();
    socket.emit('live.denied', { viewer_id: 'v-cccccccc', from_role: 'server', reason: 'live_video_disabled' });
    expect(handlers.onState).toHaveBeenLastCalledWith('denied', 'live_video_disabled');
    v.stop();
    expect(socket.sent.some((m) => m.type === 'live.stop')).toBe(false);
  });
});
