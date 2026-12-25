import { describe, expect, it } from 'vitest';
import { rolloutMetricText } from '../../src/rolloutMetric.js';
import type { RolloutResult } from '../../src/siteRollout.js';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const base: RolloutResult = {
  state: 'idle',
  reason: null,
  site: null,
  moved: 0,
  skipped: [],
  release: DIGEST,
};

describe('rolloutMetricText', () => {
  it('writes only the pass time while the pass is not stopped', () => {
    const text = rolloutMetricText(base, 1_800_000_000.9);
    expect(text).toBe(
      '# TYPE ghost_platform_rollout_pass_timestamp_seconds gauge\n' +
        'ghost_platform_rollout_pass_timestamp_seconds 1800000000\n'
    );
  });

  it('adds the stop gauge with its word and 12-hex release, and no site name', () => {
    const text = rolloutMetricText(
      { ...base, state: 'stopped', reason: 'release-refused', site: 'tenant-secret-slug' },
      10
    );
    expect(text).toContain(
      'ghost_platform_rollout_stopped{reason="release-refused",release="abababababab"} 1'
    );
    expect(text).not.toContain('tenant-secret-slug');
  });

  it('keeps a stop with no release as "-" and sanitises an odd reason', () => {
    const text = rolloutMetricText(
      { ...base, state: 'stopped', reason: 'bad "reason"', release: null },
      10
    );
    expect(text).toContain('reason="bad--reason-",release="-"} 1');
  });
});
