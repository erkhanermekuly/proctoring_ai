/**
 * Детектор объектов (ONNX, YOLO-подобный) через onnxruntime-web: WebGPU EP при webgpu, иначе wasm.
 * Модель: `${modelsBaseUrl}/object_detector/<version>/model.onnx` (+ опционально manifest.json:
 * { "input_size": 640, "classes": [...], "score_threshold": 0.35 }); wasm ORT: `${modelsBaseUrl}/onnxruntime/`.
 */
import type { FrameInput, InferenceTask, ObjectsResult, TaskInitConfig, TaskReadyInfo } from './protocol';
import { ModelUnavailableError } from './protocol';
import { createScratch, drawFrame, fetchManifest, frameSize, monoNow, numberOpt, readPixels, trimSlash, type Scratch2D } from './scratch';
import { computeLetterbox, rgbaToChw } from '../objects/letterbox';
import { COCO_CLASSES, decodeYoloOutput } from '../objects/decode';
import type { Detection } from '../objects/nms';

export interface OnnxSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, OnnxTensorLike>): Promise<Record<string, OnnxTensorLike>>;
  release?(): Promise<void>;
}
export interface OnnxTensorLike {
  readonly data: ArrayLike<number>;
  readonly dims: readonly number[];
}
export interface OnnxRuntimeLike {
  createSession(modelUrl: string, providers: string[]): Promise<OnnxSessionLike>;
  createTensor(data: Float32Array, dims: number[]): OnnxTensorLike;
  provider: string;
}

/** Загрузка onnxruntime-web с учётом backend (webgpu → bundle с JSEP). */
export async function loadOnnxRuntime(config: TaskInitConfig): Promise<OnnxRuntimeLike> {
  const ort = config.backend === 'webgpu' ? await import('onnxruntime-web/webgpu') : await import('onnxruntime-web');
  const wasmBase = config.wasmBaseUrl ?? `${trimSlash(config.modelsBaseUrl)}/onnxruntime/`;
  ort.env.wasm.wasmPaths = wasmBase.endsWith('/') ? wasmBase : `${wasmBase}/`;
  ort.env.wasm.numThreads = Math.max(1, config.numThreads ?? 1);
  return {
    provider: config.backend === 'webgpu' ? 'webgpu' : 'wasm',
    async createSession(modelUrl, providers) {
      const session = await ort.InferenceSession.create(modelUrl, { executionProviders: providers, graphOptimizationLevel: 'all' });
      return {
        inputNames: session.inputNames,
        outputNames: session.outputNames,
        run: async (feeds) => (await session.run(feeds as never)) as unknown as Record<string, OnnxTensorLike>,
        release: () => session.release(),
      };
    },
    createTensor: (data, dims) => new ort.Tensor('float32', data, dims),
  };
}

export interface ObjectDetectorTaskOptions {
  runtimeLoader?: (config: TaskInitConfig) => Promise<OnnxRuntimeLike>;
  manifestLoader?: (url: string) => Promise<Record<string, unknown> | null>;
}

export class ObjectDetectorTask implements InferenceTask<FrameInput, ObjectsResult> {
  readonly kind = 'objects' as const;
  private rt: OnnxRuntimeLike | null = null;
  private session: OnnxSessionLike | null = null;
  private scratch: Scratch2D | null = null;
  private inputSize = 640;
  private classNames: readonly string[] = COCO_CLASSES;
  private scoreThreshold = 0.35;
  private chw: Float32Array | null = null;
  private readonly opts: ObjectDetectorTaskOptions;

  constructor(options: ObjectDetectorTaskOptions = {}) {
    this.opts = options;
  }

  async init(config: TaskInitConfig): Promise<TaskReadyInfo> {
    const t0 = monoNow();
    const base = `${trimSlash(config.modelsBaseUrl)}/object_detector/${config.modelVersion}`;
    const manifest = await (this.opts.manifestLoader ?? fetchManifest)(`${base}/manifest.json`);
    this.inputSize = numberOpt(manifest?.input_size, numberOpt(config.options?.inputSize, 640));
    if (Array.isArray(manifest?.classes) && manifest.classes.every((c) => typeof c === 'string')) this.classNames = manifest.classes as string[];
    this.scoreThreshold = numberOpt(manifest?.score_threshold, numberOpt(config.options?.scoreThreshold, 0.35));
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
      throw new ModelUnavailableError('objects', `object_detector: ${String((e as Error)?.message ?? e)}`);
    }
    this.scratch = createScratch(this.inputSize, this.inputSize);
    this.chw = new Float32Array(3 * this.inputSize * this.inputSize);
    return { kind: 'objects', modelVersion: config.modelVersion, backend: config.backend, delegate: provider, loadMs: monoNow() - t0, inputSize: this.inputSize };
  }

  async run(input: FrameInput): Promise<ObjectsResult> {
    if (!this.session || !this.rt || !this.chw) throw new ModelUnavailableError('objects', 'object_detector not initialised');
    const t0 = monoNow();
    const { width, height } = frameSize(input.frame, input.width, input.height);
    const lb = computeLetterbox(width, height, this.inputSize);
    let rgba: Uint8ClampedArray;
    if (typeof ImageData !== 'undefined' && input.frame instanceof ImageData && input.frame.width === this.inputSize && input.frame.height === this.inputSize) {
      rgba = input.frame.data;
    } else {
      if (!this.scratch) throw new ModelUnavailableError('objects', 'canvas unavailable for preprocessing');
      drawFrame(this.scratch, input.frame, lb.padX, lb.padY, lb.newWidth, lb.newHeight, { sx: 0, sy: 0, sw: width, sh: height }, '#727272');
      rgba = readPixels(this.scratch);
    }
    rgbaToChw(rgba, this.inputSize, this.chw);
    const tensor = this.rt.createTensor(this.chw, [1, 3, this.inputSize, this.inputSize]);
    const outputs = await this.session.run({ [this.session.inputNames[0]]: tensor });
    const out = outputs[this.session.outputNames[0]];
    const detections: Detection[] = out ? decodeYoloOutput(out.data, out.dims, { letterbox: lb, classNames: this.classNames, scoreThreshold: this.scoreThreshold }) : [];
    return { detections, timestampMs: input.timestampMs, inferenceMs: monoNow() - t0 };
  }

  dispose(): void {
    void this.session?.release?.().catch(() => undefined);
    this.session = null;
    this.rt = null;
  }
}
