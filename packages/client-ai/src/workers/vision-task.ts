/**
 * MediaPipe FaceLandmarker (VIDEO mode, delegate GPU при WebGPU, иначе CPU): лица, bbox, head pose,
 * blink, gaze proxy + качество кадра. Модель: `${modelsBaseUrl}/face_landmarker/<version>/face_landmarker.task`,
 * wasm: `${modelsBaseUrl}/mediapipe/wasm` (см. models/README.md).
 */
import type { FrameInput, InferenceTask, TaskInitConfig, TaskReadyInfo, VisionResult, FaceObservation } from './protocol';
import { ModelUnavailableError } from './protocol';
import { createScratch, drawFrame, frameSize, monoNow, readPixels, trimSlash, type Scratch2D } from './scratch';
import { poseFromMatrix, poseFromLandmarks, type HeadPose } from '../vision/pose';
import { blinkFromBlendshapes, type BlinkState } from '../vision/blink';
import { gazeProxy, type GazeProxy } from '../vision/gaze';
import { frameQuality, type FaceBox, type FrameQuality } from '../vision/quality';
import { faceKeypoints } from '../vision/align';

interface LandmarkLike {
  x: number;
  y: number;
  z?: number;
}
interface CategoryLike {
  categoryName: string;
  score: number;
}
interface MatrixLike {
  data: number[];
}
export interface FaceLandmarkerResultLike {
  faceLandmarks: LandmarkLike[][];
  faceBlendshapes?: { categories: CategoryLike[] }[];
  facialTransformationMatrixes?: MatrixLike[];
}
export interface FaceLandmarkerLike {
  detectForVideo(frame: unknown, timestampMs: number): FaceLandmarkerResultLike;
  close(): void;
}

export interface FaceLandmarkerTaskOptions {
  numFaces?: number;
  qualityWidth?: number;
  /** Загрузчик модели (для тестов/моков); по умолчанию @mediapipe/tasks-vision. */
  loader?: (config: TaskInitConfig, delegate: 'GPU' | 'CPU') => Promise<FaceLandmarkerLike>;
}

export const NEUTRAL_QUALITY: FrameQuality = { lighting: 0.75, contrast: 0.5, blur: 0.25, faceRatio: 0, meanLuma: 128, score: 0.75 };

async function defaultLoader(config: TaskInitConfig, delegate: 'GPU' | 'CPU'): Promise<FaceLandmarkerLike> {
  const mp = await import('@mediapipe/tasks-vision');
  const base = trimSlash(config.modelsBaseUrl);
  const wasm = config.wasmBaseUrl ?? `${base}/mediapipe/wasm`;
  const fileset = await mp.FilesetResolver.forVisionTasks(wasm);
  const numFaces = typeof config.options?.numFaces === 'number' ? config.options.numFaces : 3;
  const landmarker = await mp.FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${base}/face_landmarker/${config.modelVersion}/face_landmarker.task`, delegate },
    runningMode: 'VIDEO',
    numFaces,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
  });
  return landmarker as unknown as FaceLandmarkerLike;
}

export function faceBoxFromLandmarks(lm: ArrayLike<LandmarkLike>): FaceBox {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (let i = 0; i < lm.length; i++) {
    const p = lm[i];
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const c = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
  return { x: c(minX), y: c(minY), width: c(maxX) - c(minX), height: c(maxY) - c(minY) };
}

/** Чистое преобразование результата MediaPipe в наблюдения (используется и в тестах без модели). */
export function facesFromResult(result: FaceLandmarkerResultLike): FaceObservation[] {
  const faces: FaceObservation[] = [];
  for (let i = 0; i < result.faceLandmarks.length; i++) {
    const lm = result.faceLandmarks[i];
    const matrix = result.facialTransformationMatrixes?.[i]?.data;
    const pose: HeadPose | null = (matrix ? poseFromMatrix(matrix) : null) ?? poseFromLandmarks(lm);
    const categories = result.faceBlendshapes?.[i]?.categories;
    const blink: BlinkState | null = categories ? blinkFromBlendshapes(categories) : null;
    const gaze: GazeProxy | null = lm.length >= 478 ? gazeProxy(lm) : null;
    faces.push({ box: faceBoxFromLandmarks(lm), keypoints: faceKeypoints(lm), score: 0.85, pose, blink, gaze, landmarksCount: lm.length });
  }
  return faces;
}

export class FaceLandmarkerTask implements InferenceTask<FrameInput, VisionResult> {
  readonly kind = 'vision' as const;
  private landmarker: FaceLandmarkerLike | null = null;
  private scratch: Scratch2D | null = null;
  private lastTs = -1;
  private readonly opts: FaceLandmarkerTaskOptions;

  constructor(options: FaceLandmarkerTaskOptions = {}) {
    this.opts = options;
  }

  async init(config: TaskInitConfig): Promise<TaskReadyInfo> {
    const t0 = monoNow();
    const loader = this.opts.loader ?? defaultLoader;
    let delegate: 'GPU' | 'CPU' = config.backend === 'webgpu' ? 'GPU' : 'CPU';
    try {
      this.landmarker = await loader(config, delegate);
    } catch (first) {
      if (delegate === 'GPU') {
        delegate = 'CPU';
        try {
          this.landmarker = await loader(config, delegate);
        } catch (second) {
          throw new ModelUnavailableError('vision', `face_landmarker: ${String((second as Error)?.message ?? second)}`);
        }
      } else {
        throw new ModelUnavailableError('vision', `face_landmarker: ${String((first as Error)?.message ?? first)}`);
      }
    }
    const qw = this.opts.qualityWidth ?? 160;
    this.scratch = createScratch(qw, Math.round(qw * 0.75));
    return { kind: 'vision', modelVersion: config.modelVersion, backend: config.backend, delegate, loadMs: monoNow() - t0 };
  }

  async run(input: FrameInput): Promise<VisionResult> {
    if (!this.landmarker) throw new ModelUnavailableError('vision', 'face_landmarker not initialised');
    const t0 = monoNow();
    // MediaPipe требует строго возрастающих timestamp.
    const ts = input.timestampMs <= this.lastTs ? this.lastTs + 1 : input.timestampMs;
    this.lastTs = ts;
    const result = this.landmarker.detectForVideo(input.frame, ts);
    const faces = facesFromResult(result);
    const quality = this.measureQuality(input, faces[0]?.box ?? null);
    return { faces, quality, timestampMs: input.timestampMs, inferenceMs: monoNow() - t0 };
  }

  dispose(): void {
    try {
      this.landmarker?.close();
    } catch {
      /* ignore */
    }
    this.landmarker = null;
  }

  private measureQuality(input: FrameInput, faceBox: FaceBox | null): FrameQuality {
    const { width, height } = frameSize(input.frame, input.width, input.height);
    if (typeof ImageData !== 'undefined' && input.frame instanceof ImageData) {
      return frameQuality(input.frame.data, input.frame.width, input.frame.height, { faceBox, step: Math.max(1, Math.round(input.frame.width / 160)) });
    }
    if (!this.scratch) return { ...NEUTRAL_QUALITY, faceRatio: faceBox ? faceBox.width * faceBox.height : 0 };
    try {
      drawFrame(this.scratch, input.frame, 0, 0, this.scratch.width, this.scratch.height, { sx: 0, sy: 0, sw: width, sh: height });
      return frameQuality(readPixels(this.scratch), this.scratch.width, this.scratch.height, { faceBox, step: 1 });
    } catch {
      return { ...NEUTRAL_QUALITY };
    }
  }
}
