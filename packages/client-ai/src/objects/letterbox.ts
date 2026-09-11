/** Letterbox-преобразование входа YOLO (квадрат 640) с сохранением пропорций. */
export interface Letterbox {
  size: number;
  scale: number;
  newWidth: number;
  newHeight: number;
  padX: number;
  padY: number;
  srcWidth: number;
  srcHeight: number;
}

/** Bbox в пикселях: [x1, y1, x2, y2]. */
export type Box = [number, number, number, number];

export function computeLetterbox(srcWidth: number, srcHeight: number, size = 640): Letterbox {
  const scale = Math.min(size / srcWidth, size / srcHeight);
  const newWidth = Math.round(srcWidth * scale);
  const newHeight = Math.round(srcHeight * scale);
  return {
    size,
    scale,
    newWidth,
    newHeight,
    padX: Math.floor((size - newWidth) / 2),
    padY: Math.floor((size - newHeight) / 2),
    srcWidth,
    srcHeight,
  };
}

/** Перевод bbox из координат модели в координаты исходного кадра (с clamp). */
export function unletterboxBox(box: Box, lb: Letterbox): Box {
  const x1 = clamp((box[0] - lb.padX) / lb.scale, 0, lb.srcWidth);
  const y1 = clamp((box[1] - lb.padY) / lb.scale, 0, lb.srcHeight);
  const x2 = clamp((box[2] - lb.padX) / lb.scale, 0, lb.srcWidth);
  const y2 = clamp((box[3] - lb.padY) / lb.scale, 0, lb.srcHeight);
  return [x1, y1, x2, y2];
}

/** RGBA (size×size) → CHW float32 [0..1] RGB — вход ONNX (1×3×size×size). */
export function rgbaToChw(rgba: Uint8ClampedArray | Uint8Array, size: number, out?: Float32Array): Float32Array {
  const area = size * size;
  const dst = out ?? new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    const p = i * 4;
    dst[i] = rgba[p] / 255;
    dst[area + i] = rgba[p + 1] / 255;
    dst[2 * area + i] = rgba[p + 2] / 255;
  }
  return dst;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
