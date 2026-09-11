/**
 * Захват PCM из MediaStream: AudioWorklet (inline-модуль через Blob URL) с fallback на ScriptProcessorNode.
 * Наружу отдаются Float32Array-фреймы фиксированной длины (frameSize сэмплов).
 */
export interface AudioCaptureHandle {
  sampleRate: number;
  method: 'worklet' | 'script-processor';
  stop(): void;
}

export interface AudioCaptureOptions {
  frameSize?: number;
  preferWorklet?: boolean;
}

const WORKLET_SOURCE = `
class PcmForwarder extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.len = 0; this.frame = 2048; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    this.buf.push(new Float32Array(ch)); this.len += ch.length;
    while (this.len >= this.frame) {
      const out = new Float32Array(this.frame); let off = 0;
      while (off < this.frame) {
        const head = this.buf[0]; const take = Math.min(head.length, this.frame - off);
        out.set(head.subarray(0, take), off); off += take;
        if (take === head.length) this.buf.shift(); else this.buf[0] = head.subarray(take);
      }
      this.len -= this.frame;
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('pcm-forwarder', PcmForwarder);
`;

export async function startAudioCapture(
  stream: MediaStream,
  onFrame: (samples: Float32Array, sampleRate: number) => void,
  options: AudioCaptureOptions = {},
): Promise<AudioCaptureHandle> {
  const frameSize = options.frameSize ?? 2048;
  const Ctx = (globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error('AudioContext недоступен');
  const ctx = new Ctx();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  sink.connect(ctx.destination);

  if ((options.preferWorklet ?? true) && ctx.audioWorklet && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      const node = new AudioWorkletNode(ctx, 'pcm-forwarder');
      node.port.onmessage = (ev: MessageEvent<Float32Array>) => onFrame(ev.data, ctx.sampleRate);
      source.connect(node);
      node.connect(sink);
      return {
        sampleRate: ctx.sampleRate,
        method: 'worklet',
        stop: () => {
          node.port.onmessage = null;
          try { source.disconnect(); node.disconnect(); } catch { /* ignore */ }
          void ctx.close().catch(() => undefined);
        },
      };
    } catch {
      // CSP/браузер без AudioWorklet — fallback ниже
    }
  }
  const processor = ctx.createScriptProcessor(Math.min(16384, Math.max(256, frameSize)), 1, 1);
  processor.onaudioprocess = (ev: AudioProcessingEvent) => {
    const input = ev.inputBuffer.getChannelData(0);
    onFrame(new Float32Array(input), ctx.sampleRate);
  };
  source.connect(processor);
  processor.connect(sink);
  return {
    sampleRate: ctx.sampleRate,
    method: 'script-processor',
    stop: () => {
      processor.onaudioprocess = null;
      try { source.disconnect(); processor.disconnect(); } catch { /* ignore */ }
      void ctx.close().catch(() => undefined);
    },
  };
}
