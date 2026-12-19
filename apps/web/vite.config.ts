import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const require = createRequire(import.meta.url);

/**
 * WASM-рантайм MediaPipe Tasks Vision отдаётся с нашего origin по пути `/mediapipe/wasm/*`
 * (ADR-001: on-premise, без внешних CDN). В dev файлы читаются из node_modules, в сборке
 * копируются в `dist/mediapipe/wasm`. Модели лежат в `public/models`.
 */
function mediapipeWasmAssets(): Plugin {
  // `exports` пакета не публикует package.json — берём каталог основного модуля.
  const wasmDir = join(dirname(require.resolve("@mediapipe/tasks-vision")), "wasm");
  const publicPath = "/mediapipe/wasm/";
  const contentType = (name: string) =>
    name.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8";
  return {
    name: "proctoring:mediapipe-wasm-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (!url.startsWith(publicPath)) return next();
        const file = join(wasmDir, url.slice(publicPath.length));
        if (!file.startsWith(`${wasmDir}${sep}`) || !existsSync(file) || !statSync(file).isFile()) return next();
        response.setHeader("Content-Type", contentType(file));
        response.setHeader("Cache-Control", "no-cache");
        createReadStream(file).pipe(response);
      });
    },
    generateBundle() {
      for (const name of readdirSync(wasmDir)) {
        this.emitFile({
          type: "asset",
          fileName: `mediapipe/wasm/${name}`,
          source: readFileSync(join(wasmDir, name)),
        });
      }
    },
  };
}

/**
 * WASM-рантайм onnxruntime-web для локальной сверки личности (`proctoring/identity`) отдаётся с
 * нашего origin по пути `/ort/*`. Нужен только однопоточный WASM-вариант: без WebGPU, JSEP и
 * потоков (SharedArrayBuffer потребовал бы cross-origin isolation всего приложения).
 * JS-загрузчик рантайма встроен в бандл воркера (`onnxruntime-web/wasm`), отдельный `.mjs` не
 * публикуется. Копию `.wasm`, которую Vite сам кладёт в `assets/` по ссылке из бандла, сборка
 * убирает: воркер загружает рантайм только по фиксированному адресу `/ort/`.
 */
function onnxWasmAssets(): Plugin {
  // `exports` пакета не публикует package.json — берём каталог основного модуля (dist).
  const distDir = dirname(require.resolve("onnxruntime-web"));
  const files = ["ort-wasm-simd-threaded.wasm"];
  const publicPath = "/ort/";
  return {
    name: "proctoring:onnx-wasm-assets",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const name = (request.url?.split("?")[0] ?? "").slice(publicPath.length);
        if (!request.url?.startsWith(publicPath) || !files.includes(name)) return next();
        response.setHeader("Content-Type", name.endsWith(".wasm") ? "application/wasm" : "text/javascript; charset=utf-8");
        response.setHeader("Cache-Control", "no-cache");
        createReadStream(join(distDir, name)).pipe(response);
      });
    },
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (/^assets\/ort-wasm-simd-threaded[^/]*\.wasm$/.test(fileName)) delete bundle[fileName];
      }
      for (const name of files) {
        this.emitFile({ type: "asset", fileName: `ort/${name}`, source: readFileSync(join(distDir, name)) });
      }
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    mediapipeWasmAssets(),
    onnxWasmAssets(),
    {
      name: "proctoring:no-demo-build",
      apply: "build",
      configResolved({ env }) {
        if (env.VITE_DEMO_LOGIN === "true" || env.VITE_DEMO_ACCOUNTS) {
          throw new Error("Demo credentials are forbidden in web builds");
        }
      },
    },
  ],
  // Web Worker'ы (proctoring/ai.worker.ts) собираются как ES-модули:
  // `new Worker(new URL("./ai.worker.ts", import.meta.url), { type: "module" })`.
  worker: { format: "es" },
  build: {
    sourcemap: false,
    rollupOptions: {
      output: {
        // Библиотеки меняются реже кода приложения: отдельные чанки остаются в кэше браузера
        // между выкатами. Переводы kk/en — по одному чанку на язык (src/i18n.ts грузит их лениво).
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react";
          if (/[\\/]node_modules[\\/](i18next|react-i18next)[\\/]/.test(id)) return "i18n";
          const locale = /[\\/]src[\\/]locales[\\/](kk|en)[\\/]/.exec(id);
          return locale ? `locale-${locale[1]}` : undefined;
        },
      },
    },
  },
});
