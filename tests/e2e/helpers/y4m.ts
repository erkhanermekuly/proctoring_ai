import fs from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

export interface Y4mOptions {
  width?: number;
  height?: number;
  frames?: number;
  fps?: number;
  /** Vertical position of the 4:3 crop window for portrait images (0 = top, 1 = bottom). */
  verticalAnchor?: number;
}

/**
 * Converts a JPEG/PNG into a Y4M clip for Chromium's `--use-file-for-fake-video-capture`.
 * No ffmpeg/PIL on the host: the image is decoded in the browser, drawn on a canvas (cover-crop to
 * 4:3), converted RGBA → I420 (BT.601 limited range) in JS and written as
 * `YUV4MPEG2 W640 H480 F15:1 Ip A1:1 C420jpeg` + N × (`FRAME\n` + Y + U + V).
 */
export async function imageToY4m(page: Page, imagePath: string, outFile: string, options: Y4mOptions = {}): Promise<void> {
  const { width = 640, height = 480, frames = 30, fps = 15, verticalAnchor = 0.42 } = options;
  const base64 = fs.readFileSync(imagePath).toString("base64");
  const mime = imagePath.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  await page.setContent("<!doctype html><title>y4m</title><body></body>");
  const planes = await page.evaluate(
    async ({ base64, mime, width, height, verticalAnchor }) => {
      const image = new Image();
      image.src = `data:${mime};base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("no 2d context");
      const sw = image.naturalWidth;
      const sh = image.naturalHeight;
      const target = width / height;
      let cx = 0;
      let cy = 0;
      let cw = sw;
      let ch = sh;
      if (sw / sh > target) {
        cw = sh * target;
        cx = (sw - cw) / 2;
      } else {
        ch = sw / target;
        cy = (sh - ch) * verticalAnchor;
      }
      context.drawImage(image, cx, cy, cw, ch, 0, 0, width, height);
      const rgba = context.getImageData(0, 0, width, height).data;
      const y = new Uint8Array(width * height);
      const u = new Uint8Array((width / 2) * (height / 2));
      const v = new Uint8Array((width / 2) * (height / 2));
      const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
      for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1) {
          const i = (row * width + col) * 4;
          y[row * width + col] = clamp(16 + (65.481 * rgba[i] + 128.553 * rgba[i + 1] + 24.966 * rgba[i + 2]) / 255);
        }
      }
      for (let row = 0; row < height; row += 2) {
        for (let col = 0; col < width; col += 2) {
          let r = 0;
          let g = 0;
          let b = 0;
          for (const [dy, dx] of [
            [0, 0],
            [0, 1],
            [1, 0],
            [1, 1],
          ]) {
            const i = ((row + dy) * width + (col + dx)) * 4;
            r += rgba[i];
            g += rgba[i + 1];
            b += rgba[i + 2];
          }
          r /= 4;
          g /= 4;
          b /= 4;
          const index = (row / 2) * (width / 2) + col / 2;
          u[index] = clamp(128 + (-37.797 * r - 74.203 * g + 112.0 * b) / 255);
          v[index] = clamp(128 + (112.0 * r - 93.786 * g - 18.214 * b) / 255);
        }
      }
      const toBase64 = (bytes: Uint8Array) => {
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        return btoa(binary);
      };
      return { y: toBase64(y), u: toBase64(u), v: toBase64(v) };
    },
    { base64, mime, width, height, verticalAnchor },
  );
  const frame = Buffer.concat([
    Buffer.from("FRAME\n", "ascii"),
    Buffer.from(planes.y, "base64"),
    Buffer.from(planes.u, "base64"),
    Buffer.from(planes.v, "base64"),
  ]);
  const expected = 6 + width * height * 1.5;
  if (frame.length !== expected) throw new Error(`bad frame size ${frame.length} != ${expected}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F${fps}:1 Ip A1:1 C420jpeg\n`, "ascii");
  const fd = fs.openSync(outFile, "w");
  try {
    fs.writeSync(fd, header);
    for (let index = 0; index < frames; index += 1) fs.writeSync(fd, frame);
  } finally {
    fs.closeSync(fd);
  }
}

/** Renders the first frame of a Y4M file back to RGB on a canvas (visual sanity check). */
export async function previewY4m(page: Page, file: string): Promise<Buffer> {
  const data = fs.readFileSync(file);
  const headerEnd = data.indexOf(0x0a);
  const header = data.subarray(0, headerEnd).toString("ascii");
  const width = Number(/W(\d+)/.exec(header)?.[1]);
  const height = Number(/H(\d+)/.exec(header)?.[1]);
  const start = headerEnd + 1 + 6;
  const size = width * height * 1.5;
  const frame = data.subarray(start, start + size).toString("base64");
  await page.setContent(`<!doctype html><canvas id="c" width="${width}" height="${height}"></canvas>`);
  await page.evaluate(
    ({ frame, width, height }) => {
      const bytes = Uint8Array.from(atob(frame), (c) => c.charCodeAt(0));
      const canvas = document.getElementById("c") as HTMLCanvasElement;
      const context = canvas.getContext("2d")!;
      const image = context.createImageData(width, height);
      const uOffset = width * height;
      const vOffset = uOffset + (width / 2) * (height / 2);
      for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1) {
          const Y = bytes[row * width + col] - 16;
          const U = bytes[uOffset + (row >> 1) * (width / 2) + (col >> 1)] - 128;
          const V = bytes[vOffset + (row >> 1) * (width / 2) + (col >> 1)] - 128;
          const i = (row * width + col) * 4;
          image.data[i] = 1.164 * Y + 1.596 * V;
          image.data[i + 1] = 1.164 * Y - 0.392 * U - 0.813 * V;
          image.data[i + 2] = 1.164 * Y + 2.017 * U;
          image.data[i + 3] = 255;
        }
      }
      context.putImageData(image, 0, 0);
    },
    { frame, width, height },
  );
  return page.locator("#c").screenshot();
}
