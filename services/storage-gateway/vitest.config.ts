import { configDefaults, defineConfig } from 'vitest/config';

// The real-safety test needs the real reader and safety service's images and names. Only the real-safety
// job runs it: that job sets STORAGE_GATEWAY_REAL_SAFETY=1 and names the file. Every other run leaves it out,
// so the ordinary job never runs it without the names. With the flag set and the names missing, the test
// itself fails (test/support/ci-guard.ts), so that job cannot go green by skipping.
const REAL_SAFETY_TEST = 'test/picture-real-safety.test.ts';
const runsRealSafety = process.env.STORAGE_GATEWAY_REAL_SAFETY === '1';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: runsRealSafety
      ? configDefaults.exclude
      : [...configDefaults.exclude, REAL_SAFETY_TEST],
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      // contracts.ts holds only types and one constant list; the
      // behaviour it describes is covered where it is implemented.
      // main.ts is the process entry (signal handlers and exit codes) and
      // cannot be imported without starting the service; everything it
      // calls is covered through startGateway.
      exclude: ['src/contracts.ts', 'src/main.ts'],
      thresholds: {
        // Above 90% is non-negotiable here: this is input parsing on a
        // permission boundary, and an untested branch in the key guard is
        // the failure mode that lets one tenant read another's media.
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
});
