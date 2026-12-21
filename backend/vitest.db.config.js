// Tests that need a real PostgreSQL. Run them with scripts/tests/test-workspace-db.sh,
// which starts a throwaway server; never against a real site database.
import { defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

const config = mergeConfig(base, defineConfig({
  test: { include: ['tests/db/**/*.db.test.js'], fileParallelism: false },
}));
config.test.exclude = ['**/node_modules/**']; // the main config excludes tests/db

export default config;
