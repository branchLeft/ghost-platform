import { defineConfig } from 'vitest/config';

// Image tests only: they start a real Ghost container from the built image.
// The default vitest.config.ts excludes test/image/**, so these run under this
// config (passed with --config) instead of being filtered out.
export default defineConfig({
  test: {
    include: ['test/image/**/*.image.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30000,
  },
});
