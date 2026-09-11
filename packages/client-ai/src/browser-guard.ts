/**
 * Browser guard (ТЗ §14): TAB_HIDDEN, WINDOW_BLUR, FULLSCREEN_EXIT, SCREEN_SHARE_STOP / SCREEN_TRACK_ENDED,
 * CAMERA_LOST / MIC_LOST (track ended/muted/devicechange), NETWORK_LOST (offline/online + reportNetwork),
 * COPY_PASTE (в запрещённом режиме, с preventDefault). Severity — из каталога events.json.
 *
 * Ограничение ТЗ §14: в обычном web-режиме нельзя гарантировать блокировку ОС; guard фиксирует
 * события, а не предотвращает действия (кроме copy/paste/contextmenu внутри страницы).
 */
import type { EventType, SensorState } from '@proctoring/contracts';
import { boundTracker, instantEmission, type EmissionHandler } from './detectors/types';
import type { EpisodeTracker } from './detectors/episode';
import type { SensorPatch } from './sensor-status';

export interface BrowserGuardOptions {
  emit: EmissionHandler;
  now: () => number;
  onSensor?: (patch: SensorPatch) => void;
  blockCopyPaste?: boolean;
  requireFullscreen?: boolean;
  /** Мьют трека дольше этого (мс) считается потерей устройства. */
  muteLostMs?: number;
  /** Окно после pagehide/offline, в котором конец screen-трека считается техническим. */
  technicalWindowMs?: number;
  blurDebounceMs?: number;
  maxSegmentMs?: number;
  document?: Document | null;
  window?: (Window & typeof globalThis) | null;
  mediaDevices?: MediaDevices | null;
}

export interface GuardState {
  tabHidden: boolean;
  windowBlurred: boolean;
  fullscreen: boolean;
  fullscreenExited: boolean;
  networkLost: boolean;
  cameraLost: boolean;
  micLost: boolean;
  screenActive: boolean;
}

/** Эпизод «включён/выключен» поверх EpisodeTracker: открытие сразу, сегменты каждые 30 с, закрытие с точным временем. */
class Span {
  private active = false;
  constructor(private readonly tracker: EpisodeTracker) {}
  get isActive(): boolean {
    return this.active;
  }
  begin(atMs: number, payload: Record<string, unknown> = {}): void {
    if (this.active) return;
    this.active = true;
    this.tracker.update(true, { confidence: 1, quality: 1, payload }, atMs);
  }
  end(atMs: number, payload: Record<string, unknown> = {}): void {
    if (!this.active) return;
    this.active = false;
    this.tracker.update(true, { confidence: 1, quality: 1, payload }, atMs);
    this.tracker.close(atMs);
  }
  tick(atMs: number): void {
    if (this.active) this.tracker.update(true, { confidence: 1, quality: 1 }, atMs);
  }
}

interface TrackWatch {
  track: MediaStreamTrack;
  handlers: Array<[string, EventListener]>;
  muteTimer: ReturnType<typeof setTimeout> | null;
}

export class BrowserGuard {
  private readonly opts: BrowserGuardOptions;
  private readonly doc: Document | null;
  private readonly win: (Window & typeof globalThis) | null;
  private readonly spans: Record<'tab' | 'blur' | 'fullscreen' | 'network' | 'camera' | 'mic', Span>;
  private listeners: Array<[EventTarget, string, EventListener]> = [];
  private started = false;
  private wasFullscreen = false;
  private browserOffline = false;
  private appNetworkLost = false;
  private blurTimer: ReturnType<typeof setTimeout> | null = null;
  private unloadingAt: number | null = null;
  private offlineAt: number | null = null;
  private screenWatch: TrackWatch | null = null;
  private cameraWatch: TrackWatch | null = null;
  private micWatch: TrackWatch | null = null;
  private screenDetachedByApp = false;
  private copyPasteCount = 0;

  constructor(options: BrowserGuardOptions) {
    this.opts = options;
    this.doc = options.document === undefined ? (typeof document !== 'undefined' ? document : null) : options.document;
    this.win = options.window === undefined ? (typeof window !== 'undefined' ? window : null) : options.window;
    const mk = (eventType: EventType, detector: 'browser_guard' | 'sensor_guard'): Span =>
      new Span(boundTracker({ eventType, detector, emit: options.emit }, { minDurationMs: 0, minSamples: 1, releaseMs: 0, maxSegmentMs: options.maxSegmentMs }));
    this.spans = {
      tab: mk('TAB_HIDDEN', 'browser_guard'),
      blur: mk('WINDOW_BLUR', 'browser_guard'),
      fullscreen: mk('FULLSCREEN_EXIT', 'browser_guard'),
      network: mk('NETWORK_LOST', 'sensor_guard'),
      camera: mk('CAMERA_LOST', 'sensor_guard'),
      mic: mk('MIC_LOST', 'sensor_guard'),
    };
  }

  get state(): GuardState {
    return {
      tabHidden: this.spans.tab.isActive,
      windowBlurred: this.spans.blur.isActive,
      fullscreen: this.isFullscreen(),
      fullscreenExited: this.spans.fullscreen.isActive,
      networkLost: this.spans.network.isActive,
      cameraLost: this.spans.camera.isActive,
      micLost: this.spans.mic.isActive,
      screenActive: !!this.screenWatch && this.screenWatch.track.readyState === 'live',
    };
  }

  get copyPasteEvents(): number {
    return this.copyPasteCount;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const doc = this.doc;
    const win = this.win;
    if (doc) {
      this.listen(doc, 'visibilitychange', () => this.onVisibility());
      this.listen(doc, 'fullscreenchange', () => this.onFullscreenChange());
      this.listen(doc, 'webkitfullscreenchange', () => this.onFullscreenChange());
      for (const type of ['copy', 'cut', 'paste'] as const) this.listen(doc, type, (ev) => this.onClipboard(type, ev));
      this.listen(doc, 'contextmenu', (ev) => {
        if (this.opts.blockCopyPaste) ev.preventDefault();
      });
      this.wasFullscreen = this.isFullscreen();
      if (doc.visibilityState === 'hidden') this.spans.tab.begin(this.opts.now());
    }
    if (win) {
      this.listen(win, 'blur', () => this.onBlur());
      this.listen(win, 'focus', () => this.onFocus());
      this.listen(win, 'offline', () => this.setBrowserOffline(true));
      this.listen(win, 'online', () => this.setBrowserOffline(false));
      this.listen(win, 'pagehide', () => (this.unloadingAt = this.opts.now()));
      this.listen(win, 'beforeunload', () => (this.unloadingAt = this.opts.now()));
      const nav = win.navigator as Navigator | undefined;
      if (nav && typeof nav.onLine === 'boolean' && !nav.onLine) this.setBrowserOffline(true);
    }
    const md = this.mediaDevices();
    if (md && typeof md.addEventListener === 'function') this.listen(md, 'devicechange', () => void this.onDeviceChange());
    this.opts.onSensor?.({ network: this.networkState(), fullscreen: this.fullscreenState() });
  }

  /** Останавливает наблюдение и закрывает открытые эпизоды текущим временем. */
  stop(): void {
    if (!this.started) return;
    this.started = false;
    const now = this.opts.now();
    for (const [target, type, fn] of this.listeners) target.removeEventListener(type, fn);
    this.listeners = [];
    if (this.blurTimer) clearTimeout(this.blurTimer);
    this.blurTimer = null;
    this.unwatch(this.screenWatch);
    this.unwatch(this.cameraWatch);
    this.unwatch(this.micWatch);
    this.screenWatch = this.cameraWatch = this.micWatch = null;
    for (const span of Object.values(this.spans)) span.end(now, { reason: 'guard_stopped' });
  }

  /** Периодический вызов (~1 с) — сегментация длинных эпизодов. */
  tick(nowMs: number = this.opts.now()): void {
    for (const span of Object.values(this.spans)) span.tick(nowMs);
  }

  // ------------------------------------------------------------ streams

  attachVideo(stream: MediaStream | null): void {
    this.unwatch(this.cameraWatch);
    this.cameraWatch = null;
    const track = stream?.getVideoTracks()[0] ?? null;
    if (!track) {
      this.opts.onSensor?.({ camera: stream ? 'lost' : 'off' });
      return;
    }
    this.cameraWatch = this.watch(track, 'camera');
    this.spans.camera.end(this.opts.now(), { reason: 'track_restored' });
    this.opts.onSensor?.({ camera: track.muted ? 'degraded' : 'ok' });
  }

  attachAudio(stream: MediaStream | null): void {
    this.unwatch(this.micWatch);
    this.micWatch = null;
    const track = stream?.getAudioTracks()[0] ?? null;
    if (!track) {
      this.opts.onSensor?.({ mic: stream ? 'lost' : 'off' });
      return;
    }
    this.micWatch = this.watch(track, 'mic');
    this.spans.mic.end(this.opts.now(), { reason: 'track_restored' });
    this.opts.onSensor?.({ mic: track.muted ? 'degraded' : 'ok' });
  }

  attachScreen(stream: MediaStream | null): void {
    this.unwatch(this.screenWatch);
    this.screenWatch = null;
    this.screenDetachedByApp = false;
    const track = stream?.getVideoTracks()[0] ?? null;
    if (!track) {
      this.opts.onSensor?.({ screen_share: 'off' });
      return;
    }
    this.screenWatch = this.watch(track, 'screen');
    this.opts.onSensor?.({ screen_share: track.muted ? 'degraded' : 'ok' });
  }

  /** Приложение само отключает экран (например, при завершении) — событие не создаётся. */
  detachScreen(): void {
    this.screenDetachedByApp = true;
    this.unwatch(this.screenWatch);
    this.screenWatch = null;
    this.opts.onSensor?.({ screen_share: 'off' });
  }

  async requestFullscreen(el?: Element | null): Promise<boolean> {
    const target = el ?? this.doc?.documentElement ?? null;
    if (!target || typeof target.requestFullscreen !== 'function') return false;
    try {
      await target.requestFullscreen({ navigationUI: 'hide' });
      this.wasFullscreen = true;
      this.spans.fullscreen.end(this.opts.now(), { reason: 'fullscreen_restored' });
      this.opts.onSensor?.({ fullscreen: 'ok' });
      return true;
    } catch {
      return false;
    }
  }

  reportNetwork(lost: boolean): void {
    this.appNetworkLost = lost;
    this.syncNetwork('app');
  }

  // ------------------------------------------------------------ handlers

  private onVisibility(): void {
    const now = this.opts.now();
    if (this.doc?.visibilityState === 'hidden') {
      if (this.blurTimer) {
        clearTimeout(this.blurTimer);
        this.blurTimer = null;
      }
      this.spans.tab.begin(now);
    } else {
      this.spans.tab.end(now);
    }
  }

  private onBlur(): void {
    if (this.blurTimer) return;
    // Смена вкладки даёт blur + visibilitychange: даём visibilitychange шанс отменить WINDOW_BLUR.
    this.blurTimer = setTimeout(() => {
      this.blurTimer = null;
      if (this.doc?.visibilityState === 'hidden' || this.spans.tab.isActive) return;
      this.spans.blur.begin(this.opts.now());
    }, this.opts.blurDebounceMs ?? 250);
  }

  private onFocus(): void {
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
    this.spans.blur.end(this.opts.now());
  }

  private onFullscreenChange(): void {
    const now = this.opts.now();
    const fs = this.isFullscreen();
    if (!fs && this.wasFullscreen) this.spans.fullscreen.begin(now);
    else if (fs) this.spans.fullscreen.end(now, { reason: 'fullscreen_restored' });
    this.wasFullscreen = fs;
    this.opts.onSensor?.({ fullscreen: this.fullscreenState() });
  }

  private onClipboard(action: 'copy' | 'cut' | 'paste', ev: Event): void {
    if (!this.opts.blockCopyPaste) return;
    ev.preventDefault();
    this.copyPasteCount++;
    this.opts.emit(instantEmission('COPY_PASTE', 'browser_guard', this.opts.now(), { payload: { action, blocked: true } }));
  }

  private setBrowserOffline(offline: boolean): void {
    this.browserOffline = offline;
    if (offline) this.offlineAt = this.opts.now();
    this.syncNetwork('browser');
  }

  private syncNetwork(source: 'browser' | 'app'): void {
    const lost = this.browserOffline || this.appNetworkLost;
    const now = this.opts.now();
    if (lost) this.spans.network.begin(now, { source });
    else this.spans.network.end(now, { source });
    this.opts.onSensor?.({ network: this.networkState() });
  }

  private watch(track: MediaStreamTrack, kind: 'camera' | 'mic' | 'screen'): TrackWatch {
    const w: TrackWatch = { track, handlers: [], muteTimer: null };
    const add = (type: string, fn: EventListener): void => {
      track.addEventListener(type, fn);
      w.handlers.push([type, fn]);
    };
    add('ended', () => this.onTrackEnded(kind, w));
    add('mute', () => this.onTrackMute(kind, w, true));
    add('unmute', () => this.onTrackMute(kind, w, false));
    return w;
  }

  private unwatch(w: TrackWatch | null): void {
    if (!w) return;
    for (const [type, fn] of w.handlers) w.track.removeEventListener(type, fn);
    if (w.muteTimer) clearTimeout(w.muteTimer);
    w.handlers = [];
  }

  private onTrackEnded(kind: 'camera' | 'mic' | 'screen', w: TrackWatch): void {
    const now = this.opts.now();
    if (kind === 'screen') {
      this.unwatch(w);
      this.screenWatch = null;
      if (this.screenDetachedByApp) return;
      const technical = this.isTechnicalWindow(now) || this.browserOffline;
      const type: EventType = technical ? 'SCREEN_TRACK_ENDED' : 'SCREEN_SHARE_STOP';
      this.opts.emit(instantEmission(type, 'browser_guard', now, { payload: { reason: technical ? 'technical' : 'user_stop', label: safeLabel(w.track) } }));
      this.opts.onSensor?.({ screen_share: 'lost' });
      return;
    }
    const span = kind === 'camera' ? this.spans.camera : this.spans.mic;
    span.begin(now, { reason: 'track_ended', label: safeLabel(w.track) });
    this.opts.onSensor?.(kind === 'camera' ? { camera: 'lost' } : { mic: 'lost' });
  }

  private onTrackMute(kind: 'camera' | 'mic' | 'screen', w: TrackWatch, muted: boolean): void {
    const now = this.opts.now();
    const sensorKey = kind === 'camera' ? 'camera' : kind === 'mic' ? 'mic' : 'screen_share';
    if (muted) {
      this.opts.onSensor?.({ [sensorKey]: 'degraded' } as SensorPatch);
      if (kind === 'screen') return;
      if (w.muteTimer) clearTimeout(w.muteTimer);
      w.muteTimer = setTimeout(() => {
        w.muteTimer = null;
        if (w.track.muted && w.track.readyState === 'live') {
          (kind === 'camera' ? this.spans.camera : this.spans.mic).begin(this.opts.now(), { reason: 'track_muted', label: safeLabel(w.track) });
          this.opts.onSensor?.({ [sensorKey]: 'lost' } as SensorPatch);
        }
      }, this.opts.muteLostMs ?? 3000);
      return;
    }
    if (w.muteTimer) clearTimeout(w.muteTimer);
    w.muteTimer = null;
    if (kind !== 'screen') (kind === 'camera' ? this.spans.camera : this.spans.mic).end(now, { reason: 'track_unmuted' });
    this.opts.onSensor?.({ [sensorKey]: 'ok' } as SensorPatch);
  }

  private async onDeviceChange(): Promise<void> {
    const md = this.mediaDevices();
    if (!md || typeof md.enumerateDevices !== 'function') return;
    let devices: MediaDeviceInfo[];
    try {
      devices = await md.enumerateDevices();
    } catch {
      return;
    }
    const ids = new Set(devices.map((d) => d.deviceId).filter(Boolean));
    const check = (w: TrackWatch | null, kind: 'camera' | 'mic'): void => {
      if (!w) return;
      const settings = typeof w.track.getSettings === 'function' ? w.track.getSettings() : {};
      const id = settings.deviceId;
      if (id && !ids.has(id)) {
        (kind === 'camera' ? this.spans.camera : this.spans.mic).begin(this.opts.now(), { reason: 'device_removed', label: safeLabel(w.track) });
        this.opts.onSensor?.(kind === 'camera' ? { camera: 'lost' } : { mic: 'lost' });
      }
    };
    check(this.cameraWatch, 'camera');
    check(this.micWatch, 'mic');
  }

  // ------------------------------------------------------------ helpers

  private listen(target: EventTarget, type: string, fn: EventListener): void {
    target.addEventListener(type, fn);
    this.listeners.push([target, type, fn]);
  }

  private mediaDevices(): MediaDevices | null {
    if (this.opts.mediaDevices !== undefined) return this.opts.mediaDevices;
    const nav = this.win?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
    return nav?.mediaDevices ?? null;
  }

  private isFullscreen(): boolean {
    const d = this.doc as (Document & { webkitFullscreenElement?: Element | null }) | null;
    return !!(d && (d.fullscreenElement || d.webkitFullscreenElement));
  }

  private isTechnicalWindow(now: number): boolean {
    const w = this.opts.technicalWindowMs ?? 2000;
    return (this.unloadingAt !== null && now - this.unloadingAt <= w) || (this.offlineAt !== null && now - this.offlineAt <= w && this.browserOffline);
  }

  private networkState(): SensorState {
    return this.browserOffline || this.appNetworkLost ? 'lost' : 'ok';
  }

  private fullscreenState(): SensorState {
    if (!this.opts.requireFullscreen) return this.isFullscreen() ? 'ok' : 'off';
    return this.isFullscreen() ? 'ok' : 'lost';
  }
}

function safeLabel(track: MediaStreamTrack): string {
  return typeof track.label === 'string' ? track.label.slice(0, 64) : '';
}
