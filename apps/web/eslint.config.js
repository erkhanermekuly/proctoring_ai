import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';

export default tseslint.config(
  { ignores: ['dist', 'node_modules'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
    languageOptions: { globals: { window: 'readonly', document: 'readonly', navigator: 'readonly', localStorage: 'readonly', sessionStorage: 'readonly', fetch: 'readonly', WebSocket: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly', console: 'readonly', crypto: 'readonly', indexedDB: 'readonly', MediaStream: 'readonly', HTMLElement: 'readonly', HTMLVideoElement: 'readonly', HTMLInputElement: 'readonly', HTMLTextAreaElement: 'readonly', HTMLSelectElement: 'readonly', HTMLFormElement: 'readonly', Event: 'readonly', CustomEvent: 'readonly', AbortController: 'readonly', Blob: 'readonly', File: 'readonly', FormData: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', Headers: 'readonly', Request: 'readonly', Response: 'readonly', RequestInit: 'readonly', KeyboardEvent: 'readonly', MouseEvent: 'readonly', Element: 'readonly', Node: 'readonly', requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', performance: 'readonly', MediaRecorder: 'readonly', ImageBitmap: 'readonly', OffscreenCanvas: 'readonly', Worker: 'readonly', location: 'readonly', history: 'readonly', screen: 'readonly', HTMLCanvasElement: 'readonly', CanvasRenderingContext2D: 'readonly', MediaStreamTrack: 'readonly', AudioContext: 'readonly', globalThis: 'readonly', structuredClone: 'readonly', queueMicrotask: 'readonly', ResizeObserver: 'readonly', IntersectionObserver: 'readonly', FileReader: 'readonly', atob: 'readonly', btoa: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly', Notification: 'readonly', ProgressEvent: 'readonly', DragEvent: 'readonly', HTMLButtonElement: 'readonly', HTMLDivElement: 'readonly', HTMLAnchorElement: 'readonly', HTMLLabelElement: 'readonly', SVGSVGElement: 'readonly', process: 'readonly' } },
  },
);
