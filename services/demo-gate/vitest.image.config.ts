import { defineConfig } from 'vitest/config';

// The gate in front of a real Ghost from the built image. Needs Docker and
// IMAGE; one file at a time, each with its own container (`pnpm run test:image`).
export default defineConfig({
  test: {
    include: ['test/image/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
