import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// Every test run gets its own brand-new SQLite file, so nothing is ever reset or overwritten.
const testDb = join(tmpdir(), `esim-hub-test-${process.pid}-${Date.now()}.db`).replace(/\\/g, '/');
process.env.DATABASE_URL = `file:${testDb}`;

export default defineConfig({
  test: {
    env: { DATABASE_URL: `file:${testDb}`, NODE_ENV: 'test', INTEGRATION_MODE: 'mock' },
    globalSetup: './tests/globalSetup.ts',
    // One SQLite file shared by all test files: run them one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
