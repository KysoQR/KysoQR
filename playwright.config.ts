import { defineConfig, devices } from '@playwright/test';

/**
 * Browser end-to-end tests (`npm run test:e2e`), in e2e/.
 *
 * CAS is never called: each test fakes KysoQR's own `/api/*` routes in the
 * browser (e2e/support/fakeCas.ts), so no CAS credentials or network are
 * needed and every CAS answer (no credit, 429, rejected, paid, ...) can be
 * produced on demand.
 *
 * The VNeID flow is behind NEXT_PUBLIC_VNEID_ENABLED, inlined when the dev
 * server compiles -- so the server these tests hit must run with it on.
 * Next allows one `next dev` per project folder, so: with none running,
 * Playwright starts one on port 3000 with the flag set; with one already
 * running there, it is reused -- start yours with
 * `NEXT_PUBLIC_VNEID_ENABLED=1 npm run dev` (the VNeID tests say so when the
 * flag is off). E2E_BASE_URL points the tests at any other server.
 */
const PORT = 3000;
const baseURL = process.env.E2E_BASE_URL || `http://localhost:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  // The dev server compiles pages on first hit -- be generous.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: process.env.CI ? 1 : 2,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    locale: 'vi-VN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `npx next dev --port ${PORT}`,
        url: baseURL,
        env: { NEXT_PUBLIC_VNEID_ENABLED: '1' },
        reuseExistingServer: !process.env.CI,
        timeout: 180_000,
      },
});
