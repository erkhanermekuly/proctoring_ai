#!/usr/bin/env node
/**
 * Проверка клиентского AI в реальном Chromium: собранное приложение (dist/) поднимается на
 * локальном HTTP-сервере, страница создаёт воркер `ai.worker`, загружает MediaPipe WASM и
 * модели с того же origin и прогоняет тестовые изображения:
 *   - портрет      → ровно одно лицо, рамка и 6 ключевых точек самого крупного лица;
 *   - зеркальный портрет → прокси поворота головы (yaw) меняет знак (HEAD_AWAY, liveness);
 *   - пустая сцена → ноль лиц, предметов нет;
 *   - смартфон     → объект "phone" с confidence выше порога.
 *
 * Запуск:  npm run build && node scripts/ai-browser-check.mjs <face.jpg> <empty.jpg> <phone.jpg>
 * Требует playwright-core (PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core) и Chromium
 * (CHROME_PATH). Не входит в CI: нужен браузер с WASM SIMD и WebGL/SwiftShader.
 */
import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

const [faceImage, emptyImage, phoneImage] = process.argv.slice(2);
if (!faceImage || !emptyImage || !phoneImage) {
  console.error("usage: ai-browser-check.mjs <face.jpg> <empty.jpg> <phone.jpg>");
  process.exit(2);
}
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const dist = resolve(process.cwd(), "dist");
if (!existsSync(join(dist, "index.html"))) {
  console.error("dist/ not found: run `npm run build` first");
  process.exit(2);
}
const workerFile = readdirSync(join(dist, "assets")).find((name) => /^ai\.worker-.*\.js$/.test(name));
if (!workerFile) {
  console.error("ai.worker chunk not found in dist/assets");
  process.exit(2);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".tflite": "application/octet-stream",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".json": "application/json",
};
const images = { "/test/face.jpg": faceImage, "/test/empty.jpg": emptyImage, "/test/phone.jpg": phoneImage };

const harness = `<!doctype html><html><body><script type="module">
const worker = new Worker("/assets/${workerFile}", { type: "module" });
const results = [];
const pending = [];
worker.addEventListener("message", (event) => {
  const message = event.data;
  if (message.type === "ready" || message.type === "unavailable") { window.__ready = message; return; }
  const resolve = pending.shift();
  if (resolve) resolve(message);
});
window.__init = (backend) => new Promise((resolve) => {
  const check = () => (window.__ready ? resolve(window.__ready) : setTimeout(check, 50));
  worker.postMessage({ type: "init", backend, objects: true, headPose: true });
  check();
});
window.__frame = async (url, timestampMs, mirror = false) => {
  const blob = await (await fetch(url)).blob();
  let bitmap = await createImageBitmap(blob);
  if (mirror) {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    context.translate(bitmap.width, 0);
    context.scale(-1, 1);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    bitmap = await createImageBitmap(canvas);
  }
  const reply = new Promise((resolve) => pending.push(resolve));
  worker.postMessage({ type: "frame", bitmap, timestampMs }, [bitmap]);
  return reply;
};
</script></body></html>`;

const server = createServer((request, response) => {
  const url = request.url.split("?")[0];
  if (url === "/favicon.ico") {
    response.writeHead(204);
    response.end();
    return;
  }
  if (url === "/harness.html") {
    response.writeHead(200, {
      "Content-Type": MIME[".html"],
      "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; worker-src 'self' blob:; img-src 'self' blob:",
    });
    response.end(harness);
    return;
  }
  const file = images[url] ?? join(dist, url);
  if (!existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404);
    response.end();
    return;
  }
  response.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(response);
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
let failures = 0;
const check = (condition, message, detail = "") => {
  console.log(`[${condition ? "ok " : "FAIL"}] ${message}${detail ? ` — ${detail}` : ""}`);
  if (!condition) failures += 1;
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"],
});
try {
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    // TFLite пишет информационные строки ("INFO: Created TensorFlow Lite XNNPACK delegate") в stderr.
    if (message.type() === "error" && !message.text().startsWith("INFO:")) consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(String(error)));
  page.on("response", (response) => {
    if (response.status() >= 400) consoleErrors.push(`${response.status()} ${response.url()}`);
  });
  await page.goto(`${base}/harness.html`);
  const started = Date.now();
  const ready = await page.evaluate(() => window.__init("wasm"));
  check(ready.type === "ready", `engine ready in ${Date.now() - started} ms`, JSON.stringify(ready));
  if (ready.type !== "ready") throw new Error(`AI engine unavailable: ${ready.reason}`);
  check(ready.engine === "mediapipe", "engine is MediaPipe (not the Shape Detection fallback)");
  check(ready.capabilities?.objectDetection === true, "object detector loaded", JSON.stringify(ready.capabilities));
  check(String(ready.models?.face).startsWith("mediapipe-blazeface"), "face model version", ready.models?.face);
  check(String(ready.models?.objects).startsWith("mediapipe-efficientdet"), "object model version", ready.models?.objects);

  let timestamp = 1_000;
  const run = async (url, repeats = 3, mirror = false) => {
    let last = null;
    for (let index = 0; index < repeats; index += 1) {
      timestamp += 800;
      last = await page.evaluate(([u, ts, m]) => window.__frame(u, ts, m), [url, timestamp, mirror]);
    }
    return last;
  };
  // Прокси рыскания — как в src/proctoring/aiProtocol.ts (yawProxy).
  const yaw = (geometry) => {
    if (!geometry || geometry.keypoints.length < 3) return null;
    const [right, left, nose] = geometry.keypoints;
    const interocular = Math.abs(left.x - right.x);
    return interocular < 0.01 ? null : (nose.x - (right.x + left.x) / 2) / interocular;
  };
  const face = await run("/test/face.jpg");
  check(face.type === "observation" && face.faceCount === 1, "portrait → exactly one face", JSON.stringify({ ...face, face: undefined }));
  check(face.confidence >= 0.5, "face confidence ≥ 0.5", String(face.confidence));
  check(face.quality > 0.3, "portrait quality is usable", String(face.quality));
  check(Number.isFinite(face.screenPose?.pitch) && Number.isFinite(face.screenPose?.yaw), "head pose and eye signal", JSON.stringify(face.screenPose));
  const geometry = face.face;
  check(Boolean(geometry) && geometry.keypoints.length === 6, "largest face has 6 keypoints", JSON.stringify(geometry?.keypoints?.length));
  check(Boolean(geometry) && geometry.box.width > 0.05 && geometry.box.width <= 1, "face box is normalised", JSON.stringify(geometry?.box));
  const frontal = yaw(geometry);
  check(frontal !== null && Math.abs(frontal) < 0.6, "yaw proxy of the portrait is finite and moderate", String(frontal));
  const mirrored = await run("/test/face.jpg", 2, true);
  const flipped = yaw(mirrored.face);
  check(mirrored.faceCount === 1 && flipped !== null, "mirrored portrait → one face with keypoints", String(flipped));
  check(
    flipped !== null && frontal !== null && Math.abs(flipped + frontal) < 0.12,
    "mirroring flips the head-pose sign (HEAD_AWAY direction, liveness)",
    `yaw=${frontal?.toFixed(3)} mirrored=${flipped?.toFixed(3)}`,
  );
  const empty = await run("/test/empty.jpg");
  check(empty.type === "observation" && empty.faceCount === 0, "flat scene → zero faces", JSON.stringify(empty));
  check(empty.face === null, "flat scene → no face geometry", JSON.stringify(empty.face));
  check(empty.objectsChecked && empty.objects.length === 0, "flat scene → no objects", JSON.stringify(empty.objects));
  const phone = await run("/test/phone.jpg");
  const detected = (phone.objects ?? []).find((item) => item.label === "phone");
  check(Boolean(detected), "smartphone photo → phone detected", JSON.stringify(phone.objects));
  check(!detected || detected.confidence >= 0.45, "phone confidence ≥ 0.45 (pipeline threshold)", String(detected?.confidence));
  check(typeof phone.inferenceMs === "number" && phone.inferenceMs < 5_000, "inference time reported", `${phone.inferenceMs} ms`);
  check(consoleErrors.length === 0, "no console errors", consoleErrors.join(" | ").slice(0, 300));
} finally {
  await browser.close();
  server.close();
}
console.log(failures === 0 ? "AI BROWSER CHECK PASSED" : `AI BROWSER CHECK FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
