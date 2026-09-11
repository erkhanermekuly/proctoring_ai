import type { DetectorEmission } from '../src/detectors/types';
import type { Clock } from '../src/util/clock';

export function collector(): { list: DetectorEmission[]; emit: (e: DetectorEmission) => void } {
  const list: DetectorEmission[] = [];
  return { list, emit: (e) => list.push(e) };
}

export function fakeClock(start = 1_700_000_000_000): Clock & { advance: (ms: number) => void; set: (ms: number) => void } {
  let t = start;
  let offset = 0;
  return {
    nowMs: () => t + offset,
    monoMs: () => t,
    setOffset: (v) => (offset = v),
    getOffset: () => offset,
    advance: (ms) => (t += ms),
    set: (ms) => (t = ms),
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class FakeTrack extends EventTarget {
  readyState: 'live' | 'ended' = 'live';
  muted = false;
  enabled = true;
  constructor(
    public kind: 'video' | 'audio',
    public label = 'fake',
    public deviceId = 'dev-1',
  ) {
    super();
  }
  getSettings(): MediaTrackSettings {
    return { deviceId: this.deviceId, width: 1280, height: 720, frameRate: 30 };
  }
  stop(): void {
    this.readyState = 'ended';
  }
  end(): void {
    this.readyState = 'ended';
    this.dispatchEvent(new Event('ended'));
  }
}

export function fakeStream(tracks: FakeTrack[]): MediaStream {
  const s = {
    active: true,
    id: 'fake-stream',
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
  };
  return s as unknown as MediaStream;
}
