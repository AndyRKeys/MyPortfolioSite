import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  // One browser, one file at a time: admin runs share one database (#535).
  workers: 1,
  // A flake must show, never be retried away (#535).
  retries: 0,
  timeout: 30_000,
  use: {
    baseURL: process.env.NGINX_URL || process.env.BASE_URL || 'http://localhost:8080',
    ignoreHTTPSErrors: true,
    headless: true,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox',  use: { ...devices['Desktop Firefox'] } },
  ],
});
