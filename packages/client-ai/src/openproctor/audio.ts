/**
 * Шум/голос — порт OpenProctorAI 1:1 (StudentDashboard.tsx startAudioMonitor, ADR-022):
 * AnalyserNode (fftSize 512, smoothing 0.3), раз в 500 мс RMS байтового сигнала; выше audioRmsThreshold → шум.
 */

export const NOISE_POLL_MS = 500;

/** RMS байтовых сэмплов getByteTimeDomainData: ((x − 128) / 128)². */
export function byteRms(data: ArrayLike<number>): number {
  if (data.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i]! - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / data.length);
}

interface AnalyserLike {
  fftSize: number;
  smoothingTimeConstant: number;
  getByteTimeDomainData(array: Uint8Array): void;
  disconnect?(): void;
}

interface AudioContextLike {
  state: string;
  resume(): Promise<void>;
  close(): Promise<void>;
  createMediaStreamSource(stream: MediaStream): { connect(node: unknown): void; disconnect?(): void };
  createAnalyser(): AnalyserLike;
}

export interface NoiseMonitorOptions {
  stream: MediaStream;
  /** Шум, если RMS выше порога (без дебаунса — его держит монитор нарушений). */
  onSample: (rms: number) => void;
  onError?: (error: unknown) => void;
  audioContextFactory?: () => AudioContextLike;
}

export class NoiseMonitor {
  private ctx: AudioContextLike | null = null;
  private analyser: AnalyserLike | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private level = 0;

  constructor(private readonly opts: NoiseMonitorOptions) {}

  get lastRms(): number {
    return this.level;
  }

  async start(): Promise<boolean> {
    try {
      const factory =
        this.opts.audioContextFactory ??
        ((): AudioContextLike => {
          const Ctor = (globalThis as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike }).AudioContext ?? (globalThis as { webkitAudioContext?: new () => AudioContextLike }).webkitAudioContext;
          if (!Ctor) throw new Error('AudioContext недоступен');
          return new Ctor();
        });
      const ctx = factory();
      if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
      const source = ctx.createMediaStreamSource(this.opts.stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.3;
      source.connect(analyser);
      this.ctx = ctx;
      this.analyser = analyser;
      const data = new Uint8Array(analyser.fftSize);
      this.timer = setInterval(() => {
        const node = this.analyser;
        if (!node) return;
        if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => undefined);
        node.getByteTimeDomainData(data);
        this.level = byteRms(data);
        this.opts.onSample(this.level);
      }, NOISE_POLL_MS);
      return true;
    } catch (e) {
      this.opts.onError?.(e);
      return false;
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.analyser = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }
}
