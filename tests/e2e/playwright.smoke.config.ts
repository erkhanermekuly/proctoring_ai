import { defineConfig } from "@playwright/test";

/**
 * Smoke run against a live stand (default: the LAN review stand on :5443, API proxied by Vite).
 * Read-mostly: signs in with the stand's demo accounts, opens the key screens, takes screenshots
 * (artifacts/smoke/*.png) and checks the UI states changed recently. Run from tests/e2e:
 *
 *   SMOKE_BASE_URL=https://localhost:5443 npx playwright test -c playwright.smoke.config.ts
 */
export default defineConfig({
  testDir: "./smoke",
  outputDir: "./artifacts/smoke-results",
  timeout: 3 * 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: (process.env.SMOKE_BASE_URL ?? "https://localhost:5443").replace(/\/$/, ""),
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 960 },
    screenshot: "only-on-failure",
    trace: "off",
    video: "off",
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
});
