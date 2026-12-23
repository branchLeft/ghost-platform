import { defineConfig } from 'vitest/config';
import { BlankInstanceFirstSequencer } from './test-local/sequencer.js';

// The proof against real containers. Separate from the unit run: it needs
// Docker, and `local/prove.sh` supplies the instance and its credential.
export default defineConfig({
  test: {
    include: ['test-local/**/*.test.ts'],
    // These files reconcile the same instance; run together they would race to create the same organisation.
    fileParallelism: false,
    // check.local.test.ts must see the instance before the others set it up.
    sequence: { sequencer: BlankInstanceFirstSequencer },
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
