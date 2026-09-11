/**
 * System check (ТЗ §2, §29, §31): камера, микрофон, браузер, экран, сеть, производительность,
 * AI backend (WebGPU → WASM/CPU). Формат совместим с POST /sessions/{id}/system-check (SystemCheckIn).
 */
import { selectBackend, type AiBackend, type BackendSelection } from './backend';

export interface SystemCheckOptions {
  /** Измерение RTT до сервера (мс); например, GET /health с performance.now(). */
  ping?: () => Promise<number>;
  /** Запрашивать getUserMedia (камера+микрофон). По умолчанию true. */
  requestMedia?: boolean;
  backendPreference?: AiBackend[];
  /** Длительность замера rAF FPS и уровня микрофона (мс). */
  sampleMs?: number;
  minRafFps?: number;
  maxBenchMs?: number;
  maxRttMs?: number;
  minCameraWidth?: number;
  minCameraHeight?: number;
  navigator?: Navigator | null;
  window?: (Window & typeof globalThis) | null;
}

export interface CameraCheck {
  ok: boolean;
  label?: string;
  width: number;
  height: number;
  fps?: number;
  skipped?: boolean;
  error?: string;
}
export interface MicCheck {
  ok: boolean;
  label?: string;
  level?: number;
  skipped?: boolean;
  error?: string;
}
export interface BrowserCheck {
  ok: boolean;
  name: string;
  version: string;
  warning?: string;
  secure_context: boolean;
  media_recorder: boolean;
  h264: boolean;
  webgpu: boolean;
  wasm_simd: boolean;
  wasm_threads: boolean;
  cross_origin_isolated: boolean;
}
export interface ScreenCheck {
  ok: boolean;
  width: number;
  height: number;
  displayMediaSupported: boolean;
  pixel_ratio: number;
  fullscreen_supported: boolean;
}
export interface NetworkCheck {
  ok: boolean;
  rtt_ms?: number;
  online: boolean;
  effective_type?: string;
  downlink_mbps?: number;
  error?: string;
}
export interface PerformanceCheck {
  ok: boolean;
  raf_fps: number;
  bench_ms: number;
  hardware_concurrency: number;
  device_memory_gb?: number;
}

export interface SystemCheckResult {
  camera: CameraCheck;
  mic: MicCheck;
  browser: BrowserCheck;
  screen: ScreenCheck;
  network: NetworkCheck;
  performance: PerformanceCheck;
  ai_backend: AiBackend | 'off';
  ai_fallback: boolean;
  passed: boolean;
  client_info: Record<string, unknown>;
  checked_at: string;
  duration_ms: number;
}

export interface BrowserIdentity {
  name: string;
  version: string;
  ok: boolean;
  warning?: string;
}

/** Определение браузера по UA (ТЗ §28: актуальные Chrome/Edge; Firefox — после compatibility test). */
export function parseBrowser(ua: string): BrowserIdentity {
  const pick = (re: RegExp): string | null => {
    const m = re.exec(ua);
    return m ? m[1] : null;
  };
  const major = (v: string | null): number => (v ? parseInt(v.split('.')[0], 10) || 0 : 0);
  let name = 'unknown';
  let version: string | null = null;
  if (/Edg\//.test(ua)) {
    name = 'edge';
    version = pick(/Edg\/([\d.]+)/);
  } else if (/OPR\//.test(ua)) {
    name = 'opera';
    version = pick(/OPR\/([\d.]+)/);
  } else if (/YaBrowser\//.test(ua)) {
    name = 'yandex';
    version = pick(/YaBrowser\/([\d.]+)/);
  } else if (/Firefox\//.test(ua)) {
    name = 'firefox';
    version = pick(/Firefox\/([\d.]+)/);
  } else if (/Chrome\//.test(ua) && !/Chromium/.test(ua)) {
    name = 'chrome';
    version = pick(/Chrome\/([\d.]+)/);
  } else if (/Chromium\//.test(ua)) {
    name = 'chromium';
    version = pick(/Chromium\/([\d.]+)/);
  } else if (/Safari\//.test(ua) && /Version\//.test(ua)) {
    name = 'safari';
    version = pick(/Version\/([\d.]+)/);
  }
  const v = major(version);
  const mobile = /Mobi|Android|iPhone|iPad/.test(ua);
  if (name === 'chrome' || name === 'edge' || name === 'chromium') {
    if (v >= 110 && !mobile) return { name, version: version ?? '', ok: true };
    return { name, version: version ?? '', ok: v >= 100 && !mobile, warning: mobile ? 'mobile_not_supported' : 'outdated_browser' };
  }
  if (name === 'firefox') return { name, version: version ?? '', ok: v >= 115 && !mobile, warning: 'firefox_compatibility' };
  if (name === 'opera' || name === 'yandex') return { name, version: version ?? '', ok: v >= 90 && !mobile, warning: 'chromium_based_untested' };
  if (name === 'safari') return { name, version: version ?? '', ok: false, warning: 'safari_unsupported' };
  return { name, version: version ?? '', ok: false, warning: 'unknown_browser' };
}

/** Синтетический бенчмарк CPU (детерминированная нагрузка), результат — мс. */
export function cpuBench(iterations = 2_000_000): number {
  const t0 = nowMs();
  let acc = 0;
  for (let i = 1; i <= iterations; i++) acc += Math.sqrt(i) * Math.sin(i % 360);
  if (!Number.isFinite(acc)) return 0;
  return nowMs() - t0;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export async function measureRafFps(win: (Window & typeof globalThis) | null, sampleMs: number): Promise<number> {
  if (!win || typeof win.requestAnimationFrame !== 'function') return 0;
  return new Promise<number>((resolve) => {
    let frames = 0;
    const start = nowMs();
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      const elapsed = Math.max(1, nowMs() - start);
      resolve(Math.round((frames * 1000) / elapsed));
    };
    const tick = (): void => {
      frames++;
      if (nowMs() - start >= sampleMs) finish();
      else win.requestAnimationFrame(tick);
    };
    win.requestAnimationFrame(tick);
    setTimeout(finish, sampleMs + 250);
  });
}

async function measureMicLevel(stream: MediaStream, sampleMs: number): Promise<number | undefined> {
  const Ctx = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return undefined;
  let ctx: AudioContext | null = null;
  try {
    ctx = new Ctx();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let peak = 0;
    const start = nowMs();
    while (nowMs() - start < sampleMs) {
      analyser.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      peak = Math.max(peak, Math.sqrt(s / buf.length));
      await new Promise((r) => setTimeout(r, 50));
    }
    return Math.round(Math.min(1, peak * 4) * 100) / 100;
  } catch {
    return undefined;
  } finally {
    void ctx?.close().catch(() => undefined);
  }
}

export async function runSystemCheck(options: SystemCheckOptions = {}): Promise<SystemCheckResult> {
  const t0 = nowMs();
  const win = options.window === undefined ? (typeof window !== 'undefined' ? window : null) : options.window;
  const nav = options.navigator === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : options.navigator;
  const sampleMs = options.sampleMs ?? 500;
  const ua = nav?.userAgent ?? '';

  // ---- backend / browser capabilities
  const backend: BackendSelection = await selectBackend(options.backendPreference ?? ['webgpu', 'wasm', 'cpu']);
  const MR = (globalThis as { MediaRecorder?: { isTypeSupported?: (m: string) => boolean } }).MediaRecorder;
  const mrSupported = !!MR;
  const h264 = !!(MR && typeof MR.isTypeSupported === 'function' && safeSupported(MR.isTypeSupported, 'video/mp4;codecs=avc1'));
  const id = parseBrowser(ua);
  const secure = typeof isSecureContext === 'boolean' ? isSecureContext : true;
  const browser: BrowserCheck = {
    ok: id.ok && secure && mrSupported,
    name: id.name,
    version: id.version,
    warning: !secure ? 'insecure_context' : !mrSupported ? 'media_recorder_unavailable' : id.warning,
    secure_context: secure,
    media_recorder: mrSupported,
    h264,
    webgpu: backend.capabilities.webgpu,
    wasm_simd: backend.capabilities.wasmSimd,
    wasm_threads: backend.capabilities.wasmThreads,
    cross_origin_isolated: backend.capabilities.crossOriginIsolated,
  };

  // ---- screen
  const scr = win?.screen;
  const screen: ScreenCheck = {
    ok: !!scr && scr.width >= 1024 && scr.height >= 600,
    width: scr?.width ?? 0,
    height: scr?.height ?? 0,
    displayMediaSupported: !!nav?.mediaDevices && typeof nav.mediaDevices.getDisplayMedia === 'function',
    pixel_ratio: win?.devicePixelRatio ?? 1,
    fullscreen_supported: !!(win?.document && (win.document.fullscreenEnabled || typeof win.document.documentElement?.requestFullscreen === 'function')),
  };

  // ---- media
  const camera: CameraCheck = { ok: false, width: 0, height: 0 };
  const mic: MicCheck = { ok: false };
  const requestMedia = options.requestMedia ?? true;
  if (!requestMedia) {
    const supported = !!nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function';
    camera.ok = supported;
    camera.skipped = true;
    mic.ok = supported;
    mic.skipped = true;
  } else if (!nav?.mediaDevices || typeof nav.mediaDevices.getUserMedia !== 'function') {
    camera.error = mic.error = 'media_devices_unavailable';
  } else {
    let stream: MediaStream | null = null;
    try {
      stream = await nav.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
    } catch (e) {
      const name = (e as { name?: string })?.name ?? 'error';
      camera.error = mic.error = name;
      try {
        stream = await nav.mediaDevices.getUserMedia({ video: true });
        mic.error = name;
      } catch (e2) {
        camera.error = (e2 as { name?: string })?.name ?? name;
      }
    }
    if (stream) {
      const v = stream.getVideoTracks()[0];
      if (v) {
        const s = typeof v.getSettings === 'function' ? v.getSettings() : {};
        camera.width = s.width ?? 0;
        camera.height = s.height ?? 0;
        camera.fps = s.frameRate;
        camera.label = v.label;
        camera.ok = camera.width >= (options.minCameraWidth ?? 320) && camera.height >= (options.minCameraHeight ?? 240) && v.readyState === 'live';
        if (!camera.ok) camera.error = 'low_resolution';
      }
      const a = stream.getAudioTracks()[0];
      if (a) {
        mic.label = a.label;
        mic.level = await measureMicLevel(stream, sampleMs);
        mic.ok = a.readyState === 'live';
        delete mic.error;
      }
      for (const t of stream.getTracks()) t.stop();
    }
  }

  // ---- network
  const connection = (nav as (Navigator & { connection?: { effectiveType?: string; downlink?: number } }) | null)?.connection;
  const network: NetworkCheck = { ok: nav ? nav.onLine !== false : true, online: nav ? nav.onLine !== false : true, effective_type: connection?.effectiveType, downlink_mbps: connection?.downlink };
  if (options.ping) {
    try {
      network.rtt_ms = Math.round(await options.ping());
      network.ok = network.online && network.rtt_ms <= (options.maxRttMs ?? 1500);
    } catch (e) {
      network.ok = false;
      network.error = (e as Error)?.message ?? 'ping_failed';
    }
  }

  // ---- performance
  const rafFps = await measureRafFps(win, sampleMs);
  const benchMs = Math.round(cpuBench());
  const performanceCheck: PerformanceCheck = {
    ok: (rafFps === 0 || rafFps >= (options.minRafFps ?? 24)) && benchMs <= (options.maxBenchMs ?? 600),
    raf_fps: rafFps,
    bench_ms: benchMs,
    hardware_concurrency: nav?.hardwareConcurrency ?? 1,
    device_memory_gb: (nav as (Navigator & { deviceMemory?: number }) | null)?.deviceMemory,
  };

  const aiBackend: AiBackend | 'off' = backend.backend;
  const passed = camera.ok && mic.ok && browser.ok && screen.ok && network.ok && performanceCheck.ok;
  return {
    camera,
    mic,
    browser,
    screen,
    network,
    performance: performanceCheck,
    ai_backend: aiBackend,
    ai_fallback: backend.fallback,
    passed,
    client_info: {
      user_agent: ua,
      platform: (nav as (Navigator & { userAgentData?: { platform?: string } }) | null)?.userAgentData?.platform ?? nav?.platform ?? '',
      language: nav?.language ?? '',
      languages: nav?.languages ? [...nav.languages] : [],
      timezone: safeTimezone(),
      screen: { width: screen.width, height: screen.height, pixel_ratio: screen.pixel_ratio },
      hardware_concurrency: performanceCheck.hardware_concurrency,
      gpu_adapter: backend.capabilities.gpuAdapter,
      backend_reason: backend.reason,
      browser: { name: browser.name, version: browser.version },
    },
    checked_at: new Date().toISOString(),
    duration_ms: Math.round(nowMs() - t0),
  };
}

function safeSupported(fn: (m: string) => boolean, mime: string): boolean {
  try {
    return fn(mime);
  } catch {
    return false;
  }
}

function safeTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
  } catch {
    return '';
  }
}
