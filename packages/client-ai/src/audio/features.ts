/** Чистые аудио-признаки для VAD/multiple speakers (ТЗ §13): RMS, ZCR, спектральный центроид, pitch. */

export function rms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
  return Math.sqrt(s / samples.length);
}

export function toDbfs(value: number): number {
  return value <= 1e-9 ? -180 : 20 * Math.log10(value);
}

export function zeroCrossingRate(samples: ArrayLike<number>): number {
  if (samples.length < 2) return 0;
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i] >= 0) !== (samples[i - 1] >= 0)) crossings++;
  }
  return crossings / (samples.length - 1);
}

/** Радикс-2 FFT (окно Ханна), возвращает магнитуды 0..N/2. Длина дополняется нулями до степени двойки. */
export function fftMagnitudes(samples: ArrayLike<number>, maxSize = 2048): Float32Array {
  let n = 1;
  while (n < Math.min(samples.length, maxSize)) n <<= 1;
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  const len = Math.min(samples.length, n);
  for (let i = 0; i < len; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1 || 1));
    re[i] = samples[i] * w;
  }
  // bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const ang = (-2 * Math.PI) / size;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < size / 2; k++) {
        const a = start + k;
        const b = a + size / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  const mags = new Float32Array(n / 2 + 1);
  for (let i = 0; i <= n / 2; i++) mags[i] = Math.hypot(re[i], im[i]);
  return mags;
}

export function spectralCentroid(mags: ArrayLike<number>, sampleRate: number): number {
  let num = 0;
  let den = 0;
  const binHz = sampleRate / (2 * (mags.length - 1));
  for (let i = 0; i < mags.length; i++) {
    num += i * binHz * mags[i];
    den += mags[i];
  }
  return den > 0 ? num / den : 0;
}

/** Оценка основного тона нормализованной автокорреляцией; 0 — не найден (невокализованный сигнал). */
export function estimatePitch(samples: ArrayLike<number>, sampleRate: number, minHz = 70, maxHz = 400, threshold = 0.5): number {
  const n = samples.length;
  const minLag = Math.floor(sampleRate / maxHz);
  const maxLag = Math.min(n - 1, Math.ceil(sampleRate / minHz));
  if (maxLag <= minLag) return 0;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += samples[i] * samples[i];
  if (energy < 1e-8) return 0;
  let bestLag = 0;
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let acc = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = 0; i + lag < n; i++) {
      acc += samples[i] * samples[i + lag];
      e1 += samples[i] * samples[i];
      e2 += samples[i + lag] * samples[i + lag];
    }
    const norm = Math.sqrt(e1 * e2);
    const value = norm > 0 ? acc / norm : 0;
    if (value > best) {
      best = value;
      bestLag = lag;
    }
  }
  return best >= threshold && bestLag > 0 ? sampleRate / bestLag : 0;
}

export interface AudioFrameFeatures {
  rms: number;
  db: number;
  zcr: number;
  centroid: number;
  pitch: number;
}

/** Все признаки одного фрейма (обычно 20–50 мс, 16–48 кГц). */
export function analyzeFrame(samples: Float32Array, sampleRate: number): AudioFrameFeatures {
  const r = rms(samples);
  const mags = fftMagnitudes(samples, 2048);
  return {
    rms: r,
    db: toDbfs(r),
    zcr: zeroCrossingRate(samples),
    centroid: spectralCentroid(mags, sampleRate),
    pitch: r > 0.005 ? estimatePitch(samples, sampleRate) : 0,
  };
}
