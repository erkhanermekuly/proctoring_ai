/* global AudioWorkletProcessor, registerProcessor, sampleRate */
import { Downsampler } from "./downsample";

// Моно-захват ограниченной длины: отсчёты 16 кГц копятся в памяти и отдаются одним буфером.
class MonoCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.samples = new Int16Array(options.processorOptions.limit);
    this.count = 0;
    this.resampler = new Downsampler(sampleRate, options.processorOptions.rate);
    this.store = (value) => {
      if (this.samples && this.count < this.samples.length) {
        this.samples[this.count++] = Math.round(32767 * Math.max(-1, Math.min(1, value)));
      }
    };
    this.port.onmessage = () => this.finish();
  }
  finish() {
    if (!this.samples) return;
    const pcm = this.samples.slice(0, this.count);
    this.samples.fill(0);
    this.samples = null;
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
  }
  process(inputs) {
    if (!this.samples) return false;
    const channel = inputs[0]?.[0];
    if (channel) {
      this.resampler.push(channel, this.store);
      if (this.count === this.samples.length) this.finish();
    }
    return this.samples !== null;
  }
}
registerProcessor("bounded-mono-capture", MonoCapture);
