import { describe, expect, it } from 'vitest';
import { RingBuffer, type AssembledClip } from '../src/evidence/ring-buffer';
import { MemoryChunkStore } from '../src/evidence/store';
import { pickMimeType, codecLabel, EvidenceRecorder, type EvidenceClip, type MediaRecorderLike, VIDEO_MIME_CANDIDATES } from '../src/evidence/clip';
import { sha256Hex } from '../src/evidence/crypto';
import { fakeClock } from './helpers';

const bytes = (n: number, fill = 1): Uint8Array => new Uint8Array(n).fill(fill);

describe('RingBuffer (ТЗ §16)', () => {
  it('pre/post контекст вокруг триггера, заголовок в начале клипа', async () => {
    const clips: AssembledClip[] = [];
    const ring = new RingBuffer({ preSeconds: 5, postSeconds: 5, mergeGapMs: 2000, store: new MemoryChunkStore(), onClip: (c) => void clips.push(c) });
    await ring.push(bytes(10, 9), 0, 1000); // header
    for (let s = 0; s < 30; s++) {
      await ring.push(bytes(100, s), s * 1000, 1000);
      await ring.tick((s + 1) * 1000);
      if (s === 11) ring.trigger(12_000, 'risk_threshold', ['e1']);
    }
    expect(clips).toHaveLength(1);
    const c = clips[0];
    expect(c.parts[0]).toEqual(bytes(10, 9));
    expect(c.startedAtMs).toBe(7000);
    expect(c.endedAtMs).toBe(17_000);
    expect(c.preSeconds).toBeCloseTo(5);
    expect(c.postSeconds).toBeCloseTo(5);
    expect(c.chunkCount).toBe(10);
    expect(c.clientEventIds).toEqual(['e1']);
    // вытеснение: в буфере не больше pre + запас
    expect(ring.chunkCount).toBeLessThanOrEqual(8);
  });

  it('соседние триггеры объединяются в один клип', async () => {
    const clips: AssembledClip[] = [];
    const ring = new RingBuffer({ preSeconds: 5, postSeconds: 5, mergeGapMs: 2000, store: new MemoryChunkStore(), onClip: (c) => void clips.push(c) });
    await ring.push(bytes(4), 0, 1000);
    for (let s = 0; s < 40; s++) {
      await ring.push(bytes(50, s), s * 1000, 1000);
      await ring.tick((s + 1) * 1000);
      if (s === 10) expect(ring.trigger(10_500, 'high:PHONE_DETECTED', ['a'])).toBe(true);
      if (s === 14) expect(ring.trigger(14_500, 'risk_threshold', ['b'])).toBe(false);
      if (s === 30) expect(ring.trigger(30_500, 'manual:proctor')).toBe(true);
    }
    await ring.flush();
    expect(clips).toHaveLength(2);
    expect(clips[0].reasons).toEqual(['high:PHONE_DETECTED', 'risk_threshold']);
    expect(clips[0].clientEventIds.sort()).toEqual(['a', 'b']);
    expect(clips[0].endedAtMs).toBe(20_000);
    expect(clips[1].reasons).toEqual(['manual:proctor']);
  });
});

describe('выбор кодека и sha256', () => {
  it('предпочитает H.264, затем VP9, затем VP8', () => {
    expect(pickMimeType(VIDEO_MIME_CANDIDATES, (m) => m.includes('avc1'))?.codec).toBe('h264');
    expect(pickMimeType(VIDEO_MIME_CANDIDATES, (m) => m.includes('vp9'))?.codec).toBe('vp9');
    expect(pickMimeType(VIDEO_MIME_CANDIDATES, (m) => m === 'video/webm;codecs=vp8')?.mimeType).toBe('video/webm;codecs=vp8');
    expect(pickMimeType(VIDEO_MIME_CANDIDATES, () => false)).toBeNull();
    expect(pickMimeType(VIDEO_MIME_CANDIDATES, null)).toBeNull();
    expect(codecLabel('video/webm;codecs=vp9,opus')).toBe('vp9');
  });

  it('sha256Hex совпадает с эталоном', async () => {
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex(new Blob(['abc']))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('EvidenceRecorder с мок-MediaRecorder', () => {
  class FakeRecorder implements MediaRecorderLike {
    state: 'inactive' | 'recording' | 'paused' = 'inactive';
    ondataavailable: ((ev: { data: Blob }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onstop: (() => void) | null = null;
    timeslice = 0;
    constructor(public mimeType: string) {}
    start(timeslice?: number): void {
      this.state = 'recording';
      this.timeslice = timeslice ?? 0;
    }
    stop(): void {
      this.state = 'inactive';
    }
  }

  it('собирает EvidenceClip с sha256/codec/duration/timestamps', async () => {
    const clock = fakeClock(1_700_000_000_000);
    const clips: EvidenceClip[] = [];
    let rec: FakeRecorder | null = null;
    const recorder = new EvidenceRecorder({
      preSeconds: 5,
      postSeconds: 5,
      clock,
      emit: (c) => clips.push(c),
      storeFactory: async () => new MemoryChunkStore(),
      scopePrefix: 's1',
      mergeGapMs: 1000,
      isTypeSupported: (m) => m === 'video/webm;codecs=vp9',
      recorderFactory: (_s, mime) => (rec = new FakeRecorder(mime ?? '')),
    });
    const ok = await recorder.attach('evidence_video', {} as MediaStream);
    expect(ok).toBe(true);
    expect(rec!.timeslice).toBe(1000);
    expect(recorder.mimeFor('evidence_video')?.codec).toBe('vp9');
    const feed = async (n: number): Promise<void> => {
      for (let i = 0; i < n; i++) {
        clock.advance(1000);
        rec!.ondataavailable!({ data: new Blob([new Uint8Array(20).fill(i + 1)]) });
        await new Promise((r) => setTimeout(r, 0));
        await recorder.tick();
      }
    };
    await feed(10);
    recorder.trigger('high:MULTIPLE_FACES', clock.nowMs(), ['ev-1']);
    recorder.attachEventId('ev-2');
    await feed(8);
    expect(clips).toHaveLength(1);
    const c = clips[0];
    expect(c.kind).toBe('evidence_video');
    expect(c.mimeType).toBe('video/webm;codecs=vp9');
    expect(c.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(c.clientEventIds.sort()).toEqual(['ev-1', 'ev-2']);
    expect(c.durationMs).toBeGreaterThanOrEqual(9000);
    expect(c.durationMs).toBeLessThanOrEqual(11_000);
    expect(new Date(c.triggerAt).getTime()).toBe(1_700_000_000_000 + 10_000);
    expect(c.blob.size).toBe(20 * (c.durationMs / 1000 + 1));
    expect(c.incidentId).toBeNull();
    await recorder.stop();
    expect(rec!.state).toBe('inactive');
  });
});
