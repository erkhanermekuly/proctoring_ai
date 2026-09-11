/** Служебный canvas (OffscreenCanvas в worker, HTMLCanvasElement в main thread) для чтения пикселей и ресайза. */
import type { FrameSource } from './protocol';

export interface Scratch2D {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
  width: number;
  height: number;
}

export function createScratch(width: number, height: number): Scratch2D | null {
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) return { canvas, ctx, width, height };
    }
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) return { canvas, ctx, width, height };
    }
  } catch {
    /* jsdom / ограниченная среда */
  }
  return null;
}

export function frameSize(frame: FrameSource, fallbackW: number, fallbackH: number): { width: number; height: number } {
  if (typeof HTMLVideoElement !== 'undefined' && frame instanceof HTMLVideoElement) {
    return { width: frame.videoWidth || fallbackW, height: frame.videoHeight || fallbackH };
  }
  const f = frame as { width?: number; height?: number };
  return { width: f.width || fallbackW, height: f.height || fallbackH };
}

/**
 * Рисует кадр через аффинную матрицу (setTransform) на чёрном фоне — выравнивание лица для эмбеддера.
 * Области за пределами кадра остаются чёрными, как у cv2.warpAffine с BORDER_CONSTANT при калибровке.
 */
export function drawFrameTransformed(s: Scratch2D, frame: FrameSource, m: readonly [number, number, number, number, number, number]): void {
  const ctx = s.ctx as CanvasRenderingContext2D;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, s.width, s.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
  if (typeof ImageData !== 'undefined' && frame instanceof ImageData) {
    // putImageData игнорирует матрицу — сначала кладём кадр на промежуточный canvas
    const tmp = createScratch(frame.width, frame.height);
    if (tmp) {
      (tmp.ctx as CanvasRenderingContext2D).putImageData(frame, 0, 0);
      ctx.drawImage(tmp.canvas as CanvasImageSource, 0, 0);
    }
  } else {
    ctx.drawImage(frame as CanvasImageSource, 0, 0);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

/**
 * Рисует кадр в прямоугольник (dx, dy, dw, dh) scratch-canvas c опциональной заливкой фона.
 * ImageData рисуется через временный ImageBitmap недоступен синхронно — поэтому для ImageData
 * используется putImageData без масштабирования (тесты/inline).
 */
export function drawFrame(
  s: Scratch2D,
  frame: FrameSource,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  src?: { sx: number; sy: number; sw: number; sh: number },
  fill?: string,
): void {
  const ctx = s.ctx as CanvasRenderingContext2D;
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, s.width, s.height);
  } else {
    ctx.clearRect(0, 0, s.width, s.height);
  }
  if (typeof ImageData !== 'undefined' && frame instanceof ImageData) {
    ctx.putImageData(frame, dx, dy);
    return;
  }
  if (src) ctx.drawImage(frame as CanvasImageSource, src.sx, src.sy, src.sw, src.sh, dx, dy, dw, dh);
  else ctx.drawImage(frame as CanvasImageSource, dx, dy, dw, dh);
}

export function readPixels(s: Scratch2D): Uint8ClampedArray {
  return (s.ctx as CanvasRenderingContext2D).getImageData(0, 0, s.width, s.height).data;
}

export function trimSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/** Опциональный manifest.json рядом с моделью (input_size, classes, mean/std …). */
export async function fetchManifest(url: string): Promise<Record<string, unknown> | null> {
  if (typeof fetch !== 'function') return null;
  try {
    // manifest крошечный и несёт калибровку и параметры модели: всегда сверяемся с сервером (304 по ETag).
    // 'force-cache' отдавал бы любой закэшированный ответ, даже устаревший или 404.
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return null;
    const json: unknown = await res.json();
    return json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function numberOpt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function monoNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
