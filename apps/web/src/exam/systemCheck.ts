export interface SystemCheckPolicy {
  requiresCamera: boolean;
  requiresMicrophone: boolean;
  requiresScreenShare: boolean;
}

export type SystemCheckStage = "camera" | "microphone" | "screen_share" | "network";

export interface SystemCheckError {
  check: SystemCheckStage;
  /** Имя DOMException (`NotAllowedError`, `NotFoundError`, ...) или внутренний код. */
  code: string;
}

export interface SystemCheckDetails extends Record<string, unknown> {
  hardware_concurrency: number | null;
  effective_type: string | null;
  downlink_mbps: number | null;
  display_surface: string | null;
  latency_ms: number | null;
  online: boolean | null;
  media_recorder: boolean;
  /** Средняя яркость кадра камеры 0–255 (null — замер недоступен). */
  camera_brightness: number | null;
  /** Пиковый уровень микрофона (RMS 0–1) за время замера (null — замер недоступен). */
  microphone_level: number | null;
  errors: SystemCheckError[];
}

export interface SystemCheckResult {
  camera: boolean;
  microphone: boolean;
  screen_share: boolean;
  browser_supported: boolean;
  network_ok: boolean;
  performance_ok: boolean;
  details: SystemCheckDetails;
}

export interface FrameStats {
  /** Средняя яркость 0–255. */
  brightness: number;
  /** Стандартное отклонение яркости: почти 0 — однотонная картинка (закрытый объектив). */
  contrast: number;
}

export interface MediaProbes {
  /** Кадр камеры; null — измерить нельзя (браузер без canvas или кадр не пришёл вовремя). */
  cameraFrame?: (stream: MediaStream) => Promise<FrameStats | null>;
  /** Пиковый уровень микрофона; null — измерить нельзя (нет Web Audio). */
  microphoneLevel?: (stream: MediaStream) => Promise<number | null>;
}

export interface SystemCheckOptions {
  fetcher?: typeof fetch;
  /** Таймаут запроса `/health` (по умолчанию 5 с). */
  networkTimeoutMs?: number;
  /** Замеры сигнала камеры и микрофона (по умолчанию — через canvas и Web Audio). */
  probes?: MediaProbes;
}

const DEFAULT_API_BASE_URL = "/api/v1";
const DEFAULT_NETWORK_TIMEOUT_MS = 5_000;
/** Тёмный и однотонный кадр — закрытый объектив, шторка камеры или «чёрная» виртуальная камера. */
const DARK_BRIGHTNESS = 12;
const FLAT_CONTRAST = 6;
/**
 * Абсолютная тишина: так пишет выключенный (muted) микрофон. У рабочего микрофона без
 * шумоподавления (см. RAW_AUDIO) всегда есть собственный шум выше этого порога.
 */
const SILENT_LEVEL = 0.0001;
/** Для замера — «сырой» звук: шумоподавление обнулило бы тишину рабочего микрофона. */
const RAW_AUDIO: MediaTrackConstraints = { noiseSuppression: false, echoCancellation: false, autoGainControl: false };
const FRAME_TIMEOUT_MS = 3_000;
const MIC_SAMPLE_MS = 1_500;
const MIC_STEP_MS = 100;
/**
 * Окно замера длиннее шага (171 мс при 48 кГц): замер слышит всё время проверки. С окном 2048
 * (43 мс) больше половины звука пропускалось, и короткий сигнал принимался за тишину.
 */
const MIC_WINDOW = 8192;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Средняя яркость и контраст одного кадра (уменьшенного до 64×48). */
export async function measureCameraFrame(stream: MediaStream): Promise<FrameStats | null> {
  if (typeof document === "undefined") return null;
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    await Promise.race([video.play(), sleep(FRAME_TIMEOUT_MS)]);
    const deadline = Date.now() + FRAME_TIMEOUT_MS;
    while (video.readyState < 2 && Date.now() < deadline) await sleep(100);
    if (video.readyState < 2) return null;
    // Первые кадры после включения камеры часто тёмные (автоэкспозиция): даём ей полсекунды.
    await sleep(500);
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = data.length / 4;
    let sum = 0;
    let squares = 0;
    for (let index = 0; index < data.length; index += 4) {
      const luma = 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
      sum += luma;
      squares += luma * luma;
    }
    const brightness = sum / pixels;
    const contrast = Math.sqrt(Math.max(0, squares / pixels - brightness * brightness));
    return { brightness: Math.round(brightness), contrast: Math.round(contrast * 10) / 10 };
  } catch {
    return null;
  } finally {
    video.pause();
    video.srcObject = null;
  }
}

/** Пиковый RMS микрофона за ~1,5 с (студента просят сказать пару слов во время проверки). */
export async function measureMicrophoneLevel(stream: MediaStream): Promise<number | null> {
  const AudioContextClass =
    typeof window !== "undefined"
      ? (window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!AudioContextClass) return null;
  let context: AudioContext | null = null;
  try {
    context = new AudioContextClass();
    if (context.state === "suspended") await context.resume().catch(() => undefined);
    const analyser = context.createAnalyser();
    analyser.fftSize = MIC_WINDOW;
    context.createMediaStreamSource(stream).connect(analyser);
    const buffer = new Float32Array(analyser.fftSize);
    let peak = 0;
    const until = Date.now() + MIC_SAMPLE_MS;
    while (Date.now() < until) {
      await sleep(MIC_STEP_MS);
      analyser.getFloatTimeDomainData(buffer);
      let squares = 0;
      for (const sample of buffer) squares += sample * sample;
      peak = Math.max(peak, Math.sqrt(squares / buffer.length));
    }
    return Math.round(peak * 10_000) / 10_000;
  } catch {
    return null;
  } finally {
    await context?.close().catch(() => undefined);
  }
}

function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

function errorCode(error: unknown, fallback: string): string {
  return error instanceof DOMException ? error.name : fallback;
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

async function checkNetwork(
  apiBaseUrl: string,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs: number | null; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = nowMs();
  try {
    const response = await fetcher(`${apiBaseUrl}/health`, { cache: "no-store", signal: controller.signal });
    const latencyMs = Math.round(nowMs() - startedAt);
    return { ok: response.ok, latencyMs, error: response.ok ? null : `HTTP_${response.status}` };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    return { ok: false, latencyMs: timedOut ? Math.round(nowMs() - startedAt) : null, error: timedOut ? "NETWORK_TIMEOUT" : errorCode(error, "NETWORK_UNAVAILABLE") };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Проверка системы перед экзаменом. Экран запрашивается первым (user activation), камера и
 * микрофон — отдельными `getUserMedia`, чтобы отказ в одном устройстве не ломал проверку другого; для экрана
 * требуется `displaySurface === "monitor"` (если браузер сообщает поверхность); сеть
 * проверяется запросом `GET {apiBaseUrl}/health` с таймаутом.
 */
export async function runSystemCheck(
  policy: SystemCheckPolicy,
  apiBaseUrl: string = DEFAULT_API_BASE_URL,
  options: SystemCheckOptions = {},
): Promise<SystemCheckResult> {
  const mediaDevices = (navigator as Navigator & { mediaDevices?: Partial<MediaDevices> })
    .mediaDevices;
  const browserSupported = Boolean(
    mediaDevices && "getUserMedia" in mediaDevices && "indexedDB" in window && "WebSocket" in window,
  );
  let camera = !policy.requiresCamera;
  let microphone = !policy.requiresMicrophone;
  let screenShare = !policy.requiresScreenShare;
  let displaySurface: string | null = null;
  let cameraBrightness: number | null = null;
  let microphoneLevel: number | null = null;
  const errors: SystemCheckError[] = [];
  const probeCamera = options.probes?.cameraFrame ?? measureCameraFrame;
  const probeMicrophone = options.probes?.microphoneLevel ?? measureMicrophoneLevel;

  // getDisplayMedia первым: окно выбора экрана требует «свежей» активации пользователя, а
  // ожидание разрешений камеры и микрофона её расходует (кнопка «Проверить» → экран).
  if (policy.requiresScreenShare) {
    if (mediaDevices?.getDisplayMedia) {
      let stream: MediaStream | null = null;
      try {
        stream = await mediaDevices.getDisplayMedia({ video: true });
        const [track] = stream.getVideoTracks();
        const settings = track?.getSettings?.() as (MediaTrackSettings & { displaySurface?: string }) | undefined;
        displaySurface = settings?.displaySurface ?? null;
        screenShare = Boolean(track) && (displaySurface === null || displaySurface === "monitor");
        if (track && !screenShare) errors.push({ check: "screen_share", code: "DISPLAY_SURFACE_NOT_MONITOR" });
      } catch (error) {
        errors.push({ check: "screen_share", code: errorCode(error, "SCREEN_SHARE_UNAVAILABLE") });
      } finally {
        stopStream(stream);
      }
    } else {
      errors.push({ check: "screen_share", code: "SCREEN_SHARE_UNSUPPORTED" });
    }
  }

  if (policy.requiresCamera) {
    if (mediaDevices?.getUserMedia) {
      let stream: MediaStream | null = null;
      try {
        stream = await mediaDevices.getUserMedia({ video: true });
        camera = stream.getVideoTracks().length > 0;
        // Доступ дан — но видно ли что-то? Тёмный однотонный кадр не проходит проверку.
        const frame = camera ? await probeCamera(stream) : null;
        if (frame) {
          cameraBrightness = frame.brightness;
          if (frame.brightness < DARK_BRIGHTNESS && frame.contrast < FLAT_CONTRAST) {
            camera = false;
            errors.push({ check: "camera", code: "CAMERA_DARK" });
          }
        }
      } catch (error) {
        errors.push({ check: "camera", code: errorCode(error, "MEDIA_UNAVAILABLE") });
      } finally {
        stopStream(stream);
      }
    } else {
      errors.push({ check: "camera", code: "MEDIA_UNSUPPORTED" });
    }
  }

  if (policy.requiresMicrophone) {
    if (mediaDevices?.getUserMedia) {
      let stream: MediaStream | null = null;
      try {
        stream = await mediaDevices.getUserMedia({ audio: RAW_AUDIO });
        microphone = stream.getAudioTracks().length > 0;
        // Доступ дан — но идёт ли звук? Полная тишина бывает только у выключенного микрофона.
        const level = microphone ? await probeMicrophone(stream) : null;
        if (level !== null) {
          microphoneLevel = level;
          if (level < SILENT_LEVEL) {
            microphone = false;
            errors.push({ check: "microphone", code: "MICROPHONE_SILENT" });
          }
        }
      } catch (error) {
        errors.push({ check: "microphone", code: errorCode(error, "MEDIA_UNAVAILABLE") });
      } finally {
        stopStream(stream);
      }
    } else {
      errors.push({ check: "microphone", code: "MEDIA_UNSUPPORTED" });
    }
  }

  const fetcher = options.fetcher ?? (typeof fetch === "function" ? fetch : null);
  const network = fetcher
    ? await checkNetwork(apiBaseUrl, fetcher, options.networkTimeoutMs ?? DEFAULT_NETWORK_TIMEOUT_MS)
    : { ok: false, latencyMs: null, error: "FETCH_UNSUPPORTED" };
  if (network.error) errors.push({ check: "network", code: network.error });

  const connection = (navigator as Navigator & {
    connection?: { effectiveType?: string; downlink?: number };
  }).connection;
  const performanceOk = (navigator.hardwareConcurrency || 1) >= 2;
  return {
    camera,
    microphone,
    screen_share: screenShare,
    browser_supported: browserSupported,
    network_ok: network.ok,
    performance_ok: performanceOk,
    details: {
      hardware_concurrency: navigator.hardwareConcurrency || null,
      effective_type: connection?.effectiveType ?? null,
      downlink_mbps: connection?.downlink ?? null,
      display_surface: displaySurface,
      latency_ms: network.latencyMs,
      online: typeof navigator.onLine === "boolean" ? navigator.onLine : null,
      media_recorder: typeof MediaRecorder !== "undefined",
      camera_brightness: cameraBrightness,
      microphone_level: microphoneLevel,
      errors,
    },
  };
}
