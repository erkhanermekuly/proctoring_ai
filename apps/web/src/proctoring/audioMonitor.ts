/**
 * Локальный аудиоанализ: RMS-энергия микрофона (AnalyserNode) → `VoiceActivityDetector`.
 * На сервер уходит только подтверждённое событие VOICE_ACTIVITY, звук не записывается и не
 * передаётся. Качество сигнала снижается при клиппинге и при заглушённой дорожке.
 */
import { VoiceActivityDetector } from "./audioVad";
import type { ClientEvent } from "./events";

export interface AudioMonitorOptions {
  /** Период измерения RMS, мс. */
  intervalMs?: number;
  /** Подтверждение речи, мс (см. VoiceActivityDetector). */
  confirmationMs?: number;
  /** Инъекция для тестов. */
  createContext?: () => AudioContextLike;
  now?: () => number;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
}

export interface AudioMonitorHandle {
  stop(): void;
  /** Возобновить AudioContext после жеста пользователя (autoplay policy). */
  resume(): Promise<void>;
  /** Последнее измеренное RMS (для индикатора уровня). */
  readonly level: number;
}

export interface AnalyserLike {
  fftSize: number;
  getFloatTimeDomainData(array: Float32Array): void;
  disconnect(): void;
}

export interface AudioContextLike {
  state: string;
  createMediaStreamSource(stream: MediaStream): { connect(node: AnalyserLike): void; disconnect(): void };
  createAnalyser(): AnalyserLike;
  resume(): Promise<void>;
  close(): Promise<void>;
}

export const AUDIO_MODEL_VERSION = "vad-rms-v1";
const DEFAULT_INTERVAL_MS = 100;
const FFT_SIZE = 2048;

/** RMS и доля клиппированных сэмплов для буфера [-1; 1]. */
export function analyseSamples(samples: ArrayLike<number>): { rms: number; clipped: number } {
  if (samples.length === 0) return { rms: 0, clipped: 0 };
  let sum = 0;
  let clipped = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index];
    sum += value * value;
    if (Math.abs(value) >= 0.99) clipped += 1;
  }
  return { rms: Math.sqrt(sum / samples.length), clipped: clipped / samples.length };
}

/** Качество аудио: 1 при чистом сигнале, падает при клиппинге (перегруз микрофона). */
export function audioQuality(clippedRatio: number): number {
  return Math.max(0.2, 1 - clippedRatio * 10);
}

export function startAudioMonitor(
  stream: MediaStream,
  emit: (event: ClientEvent) => void,
  options: AudioMonitorOptions = {},
): AudioMonitorHandle {
  const setTimer = options.setInterval ?? globalThis.setInterval.bind(globalThis);
  const clearTimer = options.clearInterval ?? globalThis.clearInterval.bind(globalThis);
  const now = options.now ?? (() => Date.now());
  const createContext =
    options.createContext ??
    (() => new (globalThis as unknown as { AudioContext: new () => AudioContextLike }).AudioContext());
  const detector = new VoiceActivityDetector(emit, AUDIO_MODEL_VERSION, options.confirmationMs);
  let level = 0;
  let context: AudioContextLike | null = null;
  let source: ReturnType<AudioContextLike["createMediaStreamSource"]> | null = null;
  let analyser: AnalyserLike | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  try {
    context = createContext();
    analyser = context.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    const buffer = new Float32Array(FFT_SIZE);
    timer = setTimer(() => {
      if (!analyser || !context) return;
      const [track] = stream.getAudioTracks();
      if (!track || track.readyState !== "live" || track.muted || context.state !== "running") return;
      analyser.getFloatTimeDomainData(buffer);
      const { rms, clipped } = analyseSamples(buffer);
      level = rms;
      detector.observe(rms, now(), audioQuality(clipped));
    }, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  } catch {
    // Нет Web Audio — аудиоанализ недоступен, экзамен продолжается.
  }

  return {
    get level() {
      return level;
    },
    async resume() {
      if (context && context.state === "suspended") {
        try {
          await context.resume();
        } catch {
          /* autoplay policy: повторится при следующем жесте */
        }
      }
    },
    stop() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      try {
        source?.disconnect();
        analyser?.disconnect();
      } catch {
        /* already disconnected */
      }
      void context?.close().catch(() => undefined);
      context = null;
    },
  };
}
