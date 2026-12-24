/* global AudioWorkletProcessor, registerProcessor, sampleRate */
import { Downsampler } from "../../speech/downsample";

// Непрерывный моно-поток микрофона 16 кГц короткими порциями. Ничего не накапливается: буфер
// каждой порции передаётся получателю целиком.
class VoiceFrames extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = options.processorOptions.size;
    this.samples = new Float32Array(this.size);
    this.count = 0;
    this.resampler = new Downsampler(sampleRate, options.processorOptions.rate);
    this.active = true;
    this.port.onmessage = () => {
      this.active = false;
    };
    this.store = (value) => {
      this.samples[this.count++] = value;
      if (this.count < this.size) return;
      const full = this.samples;
      this.samples = new Float32Array(this.size);
      this.count = 0;
      this.port.postMessage(full, [full.buffer]);
    };
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (this.active && channel) this.resampler.push(channel, this.store);
    return this.active;
  }
}
registerProcessor("voice-frames", VoiceFrames);
