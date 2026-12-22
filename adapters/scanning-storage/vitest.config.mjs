import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.mjs', 'test/unit/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // ScanningStorageAdapter.js is Ghost's boot entrypoint: it requires
      // ghost-storage-base directly, which is not installed here (Ghost's
      // own image already carries it). It is excluded from coverage for
      // that reason, not because it is untested -- the image test drives it
      // inside a real Ghost container instead.
      // The host end (verdict-host/) is held to the same floor. Its process
      // entry, main.js, only wires the guard to the service and is driven by
      // the no-egress test as a real child process, which coverage cannot see.
      include: ['src/**/*.js', 'verdict-host/**/*.js', 'verdict-host/listener/**/*.mts'],
      // src/pdq-ts is the vendored pdq-ts build: it is tested at its own source
      // against the C++ reference, and here by test/unit/pdq.test.ts.
      exclude: ['src/ScanningStorageAdapter.js', 'src/pdq-ts/**', 'verdict-host/main.js'],
      thresholds: {
        // Non-negotiable for this component: it is the control that stops
        // illegal material being served, and an untested branch in it is a
        // silent gap in that control.
        lines: 90,
        statements: 90,
        functions: 90,
        branches: 90,
      },
    },
  },
});
