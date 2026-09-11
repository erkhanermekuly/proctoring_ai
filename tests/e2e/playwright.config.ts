import { defineConfig, devices } from '@playwright/test';

/**
 * Запуск против поднятого стека (docker compose):
 *   BASE_URL=http://localhost:8080 npx playwright test        — стенд без TLS (по умолчанию)
 *   BASE_URL=https://localhost:8088 npx playwright test       — тот же стенд по https
 * Сертификат стенда самоподписанный (scripts/gen-dev-cert.sh), поэтому ignoreHTTPSErrors.
 */
export default defineConfig({
  testDir: './specs',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:8080',
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    locale: 'ru-RU',
    permissions: ['camera', 'microphone'],
    launchOptions: {
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--auto-select-desktop-capture-source=Entire screen', '--enable-unsafe-webgpu'],
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
