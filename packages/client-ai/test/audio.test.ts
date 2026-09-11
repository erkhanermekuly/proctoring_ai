import { describe, expect, it } from 'vitest';
import { VoiceActivityDetector } from '../src/detectors/voice-activity';
import { pitchBimodality } from '../src/detectors/multiple-speakers';
import { rms, toDbfs, estimatePitch, fftMagnitudes, spectralCentroid } from '../src/audio/features';
import { collector } from './helpers';

const SR = 16000;
function tone(hz: number, amp: number, n = 2048, phase = 0): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR + phase) + amp * 0.3 * Math.sin((2 * Math.PI * hz * 2 * i) / SR);
  return out;
}
function noise(amp: number, n = 2048): Float32Array {
  const out = new Float32Array(n);
  let seed = 42;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    out[i] = amp * ((seed / 0xffffffff) * 2 - 1);
  }
  return out;
}

describe('audio features', () => {
  it('rms/dbfs, pitch и центроид на синтетическом тоне', () => {
    const t = tone(200, 0.3);
    expect(toDbfs(rms(t))).toBeGreaterThan(-20);
    expect(estimatePitch(t, SR)).toBeCloseTo(200, -1);
    const mags = fftMagnitudes(t);
    expect(spectralCentroid(mags, SR)).toBeGreaterThan(150);
    expect(estimatePitch(noise(0.1), SR)).toBe(0);
  });
});

describe('VoiceActivityDetector', () => {
  it('тишина → нет события; речь ≥ порога → VOICE_ACTIVITY', () => {
    const c = collector();
    const vad = new VoiceActivityDetector({ minSpeechSeconds: 1, emit: c.emit });
    let t = 0;
    for (let i = 0; i < 20; i++, t += 128) vad.processFrame(noise(0.002), SR, t);
    expect(c.list).toHaveLength(0);
    expect(vad.noiseFloor).toBeLessThan(-40);
    for (let i = 0; i < 12; i++, t += 128) vad.processFrame(tone(180, 0.2, 2048, i), SR, t);
    const open = c.list.find((e) => e.phase === 'open');
    expect(open?.eventType).toBe('VOICE_ACTIVITY');
    expect(vad.speaking).toBe(true);
    for (let i = 0; i < 10; i++, t += 128) vad.processFrame(noise(0.002), SR, t);
    const close = c.list.find((e) => e.phase === 'close');
    expect(close).toBeDefined();
    expect(close?.severity).toBe('low');
  });
});

describe('pitchBimodality', () => {
  it('две группы pitch — бимодально, одна — нет', () => {
    const two = [110, 115, 112, 118, 120, 210, 215, 220, 218, 212];
    expect(pitchBimodality(two).bimodal).toBe(true);
    const one = [110, 115, 112, 118, 120, 113, 117, 119, 111, 114];
    expect(pitchBimodality(one).bimodal).toBe(false);
  });
});
