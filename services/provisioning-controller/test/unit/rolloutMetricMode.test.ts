import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeRolloutMetricsFile } from '../../src/rolloutMetric.js';

/**
 * The controller unit runs with UMask=0077. The textfile must still be 0644, or node_exporter cannot
 * read it and the stop alert never fires.
 */
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rollout-mode-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('writeRolloutMetricsFile under a restrictive umask', () => {
  it('leaves the textfile readable by others (0644) when the process umask is 0077', async () => {
    const path = join(dir, 'rollout.prom');
    const previous = process.umask(0o077);
    try {
      writeRolloutMetricsFile(path, 'ghost_platform_rollout_pass_timestamp_seconds 1\n');
    } finally {
      process.umask(previous);
    }
    expect((await stat(path)).mode & 0o777).toBe(0o644);
  });
});
