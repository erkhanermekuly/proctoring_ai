/**
 * Выбор backend исполнения AI (ТЗ §13, ADR-004): WebGPU → WASM (SIMD/threads) → CPU.
 * Результат отражается в SensorStatus.ai_backend / ai_fallback и в system-check.
 */
export type AiBackend = 'webgpu' | 'wasm' | 'cpu';

export interface BackendCapabilities {
  webgpu: boolean;
  wasm: boolean;
  wasmSimd: boolean;
  wasmThreads: boolean;
  crossOriginIsolated: boolean;
  hardwareConcurrency: number;
  gpuAdapter: string | null;
}

export interface BackendSelection {
  backend: AiBackend;
  /** true, если выбран не первый backend из предпочтений. */
  fallback: boolean;
  reason: string;
  capabilities: BackendCapabilities;
}

interface GpuAdapterLike {
  info?: { vendor?: string; architecture?: string; device?: string };
  requestAdapterInfo?: () => Promise<{ vendor?: string; architecture?: string }>;
}

export interface BackendProbeEnv {
  navigator?: { gpu?: { requestAdapter(): Promise<GpuAdapterLike | null> }; hardwareConcurrency?: number };
  WebAssembly?: { validate(bytes: BufferSource): boolean };
  crossOriginIsolated?: boolean;
  SharedArrayBuffer?: unknown;
}

// Минимальные wasm-модули (как в wasm-feature-detect): проверка поддержки SIMD и atomics/threads.
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const THREADS_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 4, 1, 3, 1, 1, 10, 11, 1, 9, 0, 65, 0, 254, 16, 2, 0, 26, 11]);

function safeValidate(wasm: BackendProbeEnv['WebAssembly'], bytes: BufferSource): boolean {
  try {
    return Boolean(wasm && wasm.validate(bytes));
  } catch {
    return false;
  }
}

export async function probeCapabilities(env: BackendProbeEnv = globalThis as unknown as BackendProbeEnv): Promise<BackendCapabilities> {
  const caps: BackendCapabilities = {
    webgpu: false,
    wasm: typeof env.WebAssembly !== 'undefined',
    wasmSimd: false,
    wasmThreads: false,
    crossOriginIsolated: Boolean(env.crossOriginIsolated),
    hardwareConcurrency: env.navigator?.hardwareConcurrency ?? 1,
    gpuAdapter: null,
  };
  if (caps.wasm) {
    caps.wasmSimd = safeValidate(env.WebAssembly, SIMD_PROBE);
    caps.wasmThreads = safeValidate(env.WebAssembly, THREADS_PROBE) && typeof env.SharedArrayBuffer !== 'undefined' && caps.crossOriginIsolated;
  }
  const gpu = env.navigator?.gpu;
  if (gpu && typeof gpu.requestAdapter === 'function') {
    try {
      const adapter = await withTimeout(gpu.requestAdapter(), 3000);
      if (adapter) {
        caps.webgpu = true;
        const info = adapter.info ?? (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo().catch(() => undefined) : undefined);
        caps.gpuAdapter = info ? [info.vendor, info.architecture].filter(Boolean).join('/') || 'unknown' : 'unknown';
      }
    } catch {
      caps.webgpu = false;
    }
  }
  return caps;
}

export async function selectBackend(
  preference: AiBackend[] = ['webgpu', 'wasm', 'cpu'],
  env?: BackendProbeEnv,
): Promise<BackendSelection> {
  const capabilities = await probeCapabilities(env);
  const order = preference.length > 0 ? preference : ['webgpu', 'wasm', 'cpu'];
  const reasons: string[] = [];
  for (const candidate of order) {
    if (candidate === 'webgpu') {
      if (capabilities.webgpu) return { backend: 'webgpu', fallback: candidate !== order[0], reason: `webgpu adapter: ${capabilities.gpuAdapter ?? 'unknown'}`, capabilities };
      reasons.push('webgpu: adapter unavailable');
    } else if (candidate === 'wasm') {
      if (capabilities.wasm) {
        const flags = [capabilities.wasmSimd ? 'simd' : 'no-simd', capabilities.wasmThreads ? 'threads' : 'single-thread'].join(',');
        return { backend: 'wasm', fallback: candidate !== order[0], reason: `${reasons.concat(`wasm(${flags})`).join('; ')}`, capabilities };
      }
      reasons.push('wasm: WebAssembly unavailable');
    } else {
      return { backend: 'cpu', fallback: candidate !== order[0], reason: reasons.concat('cpu: последний fallback').join('; '), capabilities };
    }
  }
  return { backend: 'cpu', fallback: true, reason: reasons.concat('cpu: ничего из предпочтений недоступно').join('; '), capabilities };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
