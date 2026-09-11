/**
 * Face embedder (ONNX, например ArcFace/MobileFaceNet 112×112): кроп лица → нормализация → эмбеддинг (L2).
 * Модель: `${modelsBaseUrl}/face_embedder/<version>/model.onnx` (+ manifest.json: input_size, mean, std, file).
 * Эмбеддинг эталона не сохраняется на диск (ТЗ §12): живёт только в памяти сессии.
 */
import type { EmbedderCalibration, EmbedderInput, EmbedderResult, InferenceTask, TaskInitConfig, TaskReadyInfo } from './protocol';
import { ModelUnavailableError } from './protocol';
import { loadOnnxRuntime, type OnnxRuntimeLike, type OnnxSessionLike } from './objects-task';
import { createScratch, drawFrame, drawFrameTransformed, fetchManifest, frameSize, monoNow, numberOpt, readPixels, trimSlash, type Scratch2D } from './scratch';
import type { FaceBox } from '../vision/quality';
import { FACE_TEMPLATE_112, similarityTransform, type FaceKeypoints } from '../vision/align';

export interface FaceEmbedderTaskOptions {
  runtimeLoader?: (config: TaskInitConfig) => Promise<OnnxRuntimeLike>;
  manifestLoader?: (url: string) => Promise<Record<string, unknown> | null>;
}

/** Кроп bbox лица с полем (margin — доля от размера) в пикселях кадра. */
export function cropRect(box: FaceBox | null, width: number, height: number, margin = 0.25): { sx: number; sy: number; sw: number; sh: number } {
  if (!box) return { sx: 0, sy: 0, sw: width, sh: height };
  const side = Math.max(box.width * width, box.height * height) * (1 + 2 * margin);
  const cx = (box.x + box.width / 2) * width;
  const cy = (box.y + box.height / 2) * height;
  const sx = Math.max(0, cx - side / 2);
  const sy = Math.max(0, cy - side / 2);
  const sw = Math.min(width - sx, side);
  const sh = Math.min(height - sy, side);
  return { sx, sy, sw: Math.max(1, sw), sh: Math.max(1, sh) };
}

/** RGBA → CHW float ((x − mean) / std), формат входа ArcFace-подобных моделей. */
export function normalizeToChw(rgba: Uint8ClampedArray | Uint8Array, size: number, mean: number, std: number, out?: Float32Array): Float32Array {
  const area = size * size;
  const dst = out ?? new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    const p = i * 4;
    dst[i] = (rgba[p] - mean) / std;
    dst[area + i] = (rgba[p + 1] - mean) / std;
    dst[2 * area + i] = (rgba[p + 2] - mean) / std;
  }
  return dst;
}

/** Калибровка из manifest.json; без неё сверка не может дать откалиброванную вероятность. */
export function calibrationFromManifest(manifest: Record<string, unknown> | null | undefined): EmbedderCalibration | null {
  const c = manifest?.calibration as { method?: unknown; a?: unknown; b?: unknown } | undefined;
  if (!c || c.method !== 'platt' || typeof c.a !== 'number' || typeof c.b !== 'number' || !Number.isFinite(c.a) || !Number.isFinite(c.b)) return null;
  return { method: 'platt', a: c.a, b: c.b };
}

/** Матрица, переводящая ключевые точки кадра (0..1) в шаблон ArcFace, отмасштабированный под размер входа. */
export function alignmentMatrix(keypoints: FaceKeypoints, width: number, height: number, inputSize: number): [number, number, number, number, number, number] {
  const k = inputSize / 112;
  const src = keypoints.map(([x, y]) => [x * width, y * height] as const);
  const dst = FACE_TEMPLATE_112.map(([x, y]) => [x * k, y * k] as const);
  return similarityTransform(src, dst);
}

export function l2normalize(v: ArrayLike<number>): Float32Array {
  const out = new Float32Array(v.length);
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export class FaceEmbedderTask implements InferenceTask<EmbedderInput, EmbedderResult> {
  readonly kind = 'embedder' as const;
  private rt: OnnxRuntimeLike | null = null;
  private session: OnnxSessionLike | null = null;
  private scratch: Scratch2D | null = null;
  private inputSize = 112;
  private mean = 127.5;
  private std = 128;
  private calibration: EmbedderCalibration | null = null;
  private readonly opts: FaceEmbedderTaskOptions;

  constructor(options: FaceEmbedderTaskOptions = {}) {
    this.opts = options;
  }

  async init(config: TaskInitConfig): Promise<TaskReadyInfo> {
    const t0 = monoNow();
    const base = `${trimSlash(config.modelsBaseUrl)}/face_embedder/${config.modelVersion}`;
    const manifest = await (this.opts.manifestLoader ?? fetchManifest)(`${base}/manifest.json`);
    this.inputSize = numberOpt(manifest?.input_size, 112);
    this.mean = numberOpt(manifest?.mean, 127.5);
    this.std = numberOpt(manifest?.std, 128);
    this.calibration = calibrationFromManifest(manifest);
    let provider = config.backend === 'webgpu' ? 'webgpu' : 'wasm';
    try {
      this.rt = await (this.opts.runtimeLoader ?? loadOnnxRuntime)(config);
      const modelUrl = typeof manifest?.file === 'string' ? `${base}/${manifest.file}` : `${base}/model.onnx`;
      try {
        this.session = await this.rt.createSession(modelUrl, provider === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm']);
      } catch (e) {
        if (provider !== 'webgpu') throw e;
        provider = 'wasm';
        this.session = await this.rt.createSession(modelUrl, ['wasm']);
      }
    } catch (e) {
      throw new ModelUnavailableError('embedder', `face_embedder: ${String((e as Error)?.message ?? e)}`);
    }
    this.scratch = createScratch(this.inputSize, this.inputSize);
    return { kind: 'embedder', modelVersion: config.modelVersion, backend: config.backend, delegate: provider, loadMs: monoNow() - t0, inputSize: this.inputSize, calibration: this.calibration };
  }

  async run(input: EmbedderInput): Promise<EmbedderResult> {
    if (!this.session || !this.rt) throw new ModelUnavailableError('embedder', 'face_embedder not initialised');
    const t0 = monoNow();
    const { width, height } = frameSize(input.frame, input.width, input.height);
    let rgba: Uint8ClampedArray;
    let aligned = false;
    if (typeof ImageData !== 'undefined' && input.frame instanceof ImageData && input.frame.width === this.inputSize && input.frame.height === this.inputSize) {
      // уже подготовленный кроп 112×112 (тесты, внешняя подготовка) — считаем выровненным
      rgba = input.frame.data;
      aligned = true;
    } else {
      if (!this.scratch) throw new ModelUnavailableError('embedder', 'canvas unavailable for preprocessing');
      if (input.keypoints && input.keypoints.length === 5) {
        drawFrameTransformed(this.scratch, input.frame, alignmentMatrix(input.keypoints, width, height, this.inputSize));
        aligned = true;
      } else {
        drawFrame(this.scratch, input.frame, 0, 0, this.inputSize, this.inputSize, cropRect(input.faceBox, width, height));
      }
      rgba = readPixels(this.scratch);
    }
    const tensor = this.rt.createTensor(normalizeToChw(rgba, this.inputSize, this.mean, this.std), [1, 3, this.inputSize, this.inputSize]);
    const outputs = await this.session.run({ [this.session.inputNames[0]]: tensor });
    const out = outputs[this.session.outputNames[0]];
    if (!out) throw new ModelUnavailableError('embedder', 'empty output');
    return { embedding: l2normalize(out.data), faceBox: input.faceBox, aligned, inferenceMs: monoNow() - t0 };
  }

  dispose(): void {
    void this.session?.release?.().catch(() => undefined);
    this.session = null;
    this.rt = null;
  }
}
