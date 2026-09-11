/**
 * Часы клиента. Все ISO-метки формируются как `Date.now() + clockOffsetMs`,
 * где offset — сдвиг относительно сервера (EventBatchResult.client_offset_ms / time sync).
 */
export interface Clock {
  /** Скорректированное wall-clock время, мс epoch. */
  nowMs(): number;
  /** Монотонное время для длительностей, мс. */
  monoMs(): number;
  setOffset(offsetMs: number): void;
  getOffset(): number;
}

export function createClock(initialOffsetMs = 0): Clock {
  let offset = initialOffsetMs;
  const perf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance : null;
  return {
    nowMs: () => Date.now() + offset,
    monoMs: () => (perf ? perf.now() : Date.now()),
    setOffset: (value) => {
      offset = Number.isFinite(value) ? value : 0;
    },
    getOffset: () => offset,
  };
}

export function toIso(ms: number): string {
  return new Date(Math.round(ms)).toISOString();
}

export function toEpochSeconds(ms: number): number {
  return ms / 1000;
}
