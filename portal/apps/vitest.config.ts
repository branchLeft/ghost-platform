import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 20000,
    // One database cluster, one schema: files run one after another.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      // The process entry points only read the environment and listen (or read
      // standard input); everything they call is tested directly.
      exclude: [
        'src/tenant/main.ts',
        'src/console/main.ts',
        'src/collector/main.ts',
        'src/collector/healthMain.ts',
        'src/collector/healthTargetsMain.ts',
        'src/collector/ringRegisterMain.ts',
        'src/placement/recordMain.ts',
        'src/erasure/main.ts',
        'src/erasure/waitingMain.ts',
        'src/frontdoor/main.ts',
        'src/register/registerMain.ts',
        'src/lifecycle/main.ts',
        'src/lifecycle/stopMain.ts',
      ],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
