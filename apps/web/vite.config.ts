import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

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
        if (!file.startsWith(wasmDir) || !existsSync(file) || !statSync(file).isFile()) return next();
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

export default defineConfig({
  plugins: [react(), mediapipeWasmAssets()],
  // Web Worker'ы (proctoring/ai.worker.ts) собираются как ES-модули:
  // `new Worker(new URL("./ai.worker.ts", import.meta.url), { type: "module" })`.
  worker: { format: "es" },
  build: { sourcemap: false },
  // styles/bootstrap.scss: исходники Bootstrap 5.3 написаны на @import и старых функциях Sass —
  // предупреждения об устаревании в чужом коде не показываем.
  css: {
    preprocessorOptions: {
      scss: { quietDeps: true, silenceDeprecations: ["import", "global-builtin", "color-functions", "if-function"] },
    },
  },
});
