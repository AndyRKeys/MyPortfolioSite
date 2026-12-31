import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  // One browser, one file at a time: admin runs share one database (#535).
  workers: 1,
  // A flake must show, never be retried away (#535).
  retries: 0,
  timeout: 30_000,
  // list: Playwright's own counts, which the deploy reads (#726). summary: one
  // [<prefix>] line per deploy step for the specs mapped here (#535).
  reporter: [
    ['list'],
    ['./tests/e2e/summary-reporter.js', {
      suites: {
        'error-logger-contracts.spec.js': 'error-logger-browser',
        'csp-violations.spec.js': 'csp-violations',
        'admin-csp.spec.js': 'admin-e2e-csp',
      },
    }],
  ],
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
