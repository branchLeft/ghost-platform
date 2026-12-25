import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRolloutConfig } from '../../src/rolloutConfig.js';
import {
  rolloutMetricText,
  standingFirstStopped,
  writeRolloutMetricsFile,
  writeRolloutPassMetrics,
} from '../../src/rolloutMetric.js';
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

  it('starts the first-stopped time at now when no earlier file names the stop', () => {
    const stopped = { ...base, state: 'stopped' as const, reason: 'release-refused' };
    const text = rolloutMetricText(stopped, 500.7);
    expect(text).toContain(
      'ghost_platform_rollout_stopped_first_timestamp_seconds{reason="release-refused",release="abababababab"} 500\n'
    );
  });

  it('keeps the first-stopped time from the previous file while the same stop lasts', () => {
    const stopped = { ...base, state: 'stopped' as const, reason: 'release-refused' };
    const earlier = rolloutMetricText(stopped, 100);
    const first = standingFirstStopped(earlier, stopped);
    expect(first).toBe(100);
    const later = rolloutMetricText(stopped, 4000, first);
    expect(later).toContain(
      'ghost_platform_rollout_stopped_first_timestamp_seconds{reason="release-refused",release="abababababab"} 100\n'
    );
    expect(later).toContain('ghost_platform_rollout_pass_timestamp_seconds 4000\n');
  });

  it('starts again for a different stop, and when the file names no stop', () => {
    const stopped = { ...base, state: 'stopped' as const, reason: 'release-refused' };
    const earlier = rolloutMetricText(stopped, 100);
    expect(
      standingFirstStopped(earlier, { ...stopped, reason: 'pass-error' })
    ).toBeUndefined();
    expect(standingFirstStopped(rolloutMetricText(base, 100), stopped)).toBeUndefined();
  });

  it('a restarted controller keeps the first time on disk, and clears it after a clean pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollout-first-'));
    const path = join(dir, 'rollout.prom');
    const stopped = { ...base, state: 'stopped' as const, reason: 'release-refused' };
    writeRolloutPassMetrics(path, stopped, 100);
    // A new process reads the file the old one left.
    writeRolloutPassMetrics(path, stopped, 4000);
    expect(readFileSync(path, 'utf8')).toContain(
      'ghost_platform_rollout_stopped_first_timestamp_seconds{reason="release-refused",release="abababababab"} 100\n'
    );
    writeRolloutPassMetrics(path, base, 4100);
    writeRolloutPassMetrics(path, stopped, 4200);
    expect(readFileSync(path, 'utf8')).toContain(
      'ghost_platform_rollout_stopped_first_timestamp_seconds{reason="release-refused",release="abababababab"} 4200\n'
    );
  });

  it('writes the textfile in place, leaving no temporary file beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rollout-metric-'));
    const path = join(dir, 'rollout.prom');
    writeRolloutMetricsFile(path, 'first\n');
    writeRolloutMetricsFile(path, 'second\n');
    expect(readFileSync(path, 'utf8')).toBe('second\n');
    expect(readdirSync(dir)).toEqual(['rollout.prom']);
  });
});

describe('rollout.metricsFile', () => {
  it('is optional, and a relative path is named and refused', () => {
    const problems: string[] = [];
    const ok = parseRolloutConfig({ enabled: true, sites: [], controllerUid: 1 }, problems);
    expect(ok).toEqual({ sites: [], controllerUid: 1 });
    expect(problems).toEqual([]);
    const bad: string[] = [];
    expect(
      parseRolloutConfig(
        { enabled: true, sites: [], controllerUid: 1, metricsFile: 'rollout.prom' },
        bad
      )
    ).toBeUndefined();
    expect(bad).toEqual(['rollout.metricsFile is not an absolute path']);
  });

  it('an absolute path is kept', () => {
    const problems: string[] = [];
    const cfg = parseRolloutConfig(
      { enabled: true, sites: [], controllerUid: 1, metricsFile: '/var/lib/x/rollout.prom' },
      problems
    );
    expect(cfg?.metricsFile).toBe('/var/lib/x/rollout.prom');
    expect(problems).toEqual([]);
  });
});
