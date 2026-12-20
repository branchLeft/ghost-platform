import { defineConfig } from 'vitest/config';

// Image tests that import vitest only: they start a real Ghost container from
// the built image. Listed by name so that a node:test file (promotionUpload,
// run by `node --test` in build.yml) is never handed to vitest, which would
// report "No test suite found" for it.
export default defineConfig({
  test: {
    include: [
      'test/image/containerExport.approved.image.test.ts',
      'test/image/containerExport.bundle.image.test.ts',
      'test/image/containerExport.image.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30000,
  },
});
