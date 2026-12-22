import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Every file, the storage gateway's included, is transformed under this package's own
// tsconfig: the gateway's extends a package that this package's install does not put there.
const tsconfig = fileURLToPath(new URL('./tsconfig.json', import.meta.url));

export default defineConfig({
  // `tsconfig` is read by Vite's transform but missing from its published option type.
  oxc: { tsconfig } as never,
  test: {
    include: ['test/**/*.test.ts', 'contract/**/*.test.ts'],
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts', 'mock/**/*.ts'],
      // `src/generated` is Speckify's output, committed as generated: its own
      // tests live in Speckify, and scripts/assert-contracts-generated.py guards
      // its content. `mock/main.ts` is the process entry point (environment and
      // listen/signal handling); the mock is exercised through `createMock`.
      // `src/service/main.ts` is the real service's process entry point, the mock's
      // counterpart, run for real by the image workflow and by service/smoke.py.
      // `src/bin.ts` is three lines that only pass the process's own streams
      // to `runCli`.
      exclude: ['src/generated/**', 'mock/main.ts', 'src/bin.ts', 'src/service/main.ts'],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 90 },
    },
  },
});
