import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // Print a test's log output only if it fails, so deploy logs show real errors (#610).
    silent: 'passed-only',
    // Strip real mail/webhook credentials and block real fetch (see file header).
    setupFiles: ['./tests/setup/isolate-external-services.js'],
    env: {
      NODE_ENV:   'test',
      JWT_SECRET: 'test-secret-for-vitest',
    },
    exclude: ['**/node_modules/**', '**/tests/e2e/**', '**/tests/db/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['middleware/**', 'routes/**', 'utils/**'],
      exclude: ['tests/**'],
    },
  },
});
