import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Each file gets its own process: Relate holds a per-process single-writer lease per store.
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
