import { describe, expect, it } from 'vitest';
import type { ReapOutcome, SweepReport } from 'ghost-platform-broker/demo-reaper';
import {
  REAPER_METRIC,
  successMetricText,
  sweepSucceeded,
} from '../src/lifecycle/reaperSuccess.js';

const report = (outcomes: ReapOutcome[], skipped = false): SweepReport => ({
  outcomes: new Map(outcomes.map((o, i) => [`demo-${i}`, o])),
  skipped,
});

describe('sweepSucceeded', () => {
  it('is true for a sweep that purged everything it found', () => {
    expect(sweepSucceeded(report(['purged', 'no-longer-due']))).toBe(true);
  });
  it('is true for an empty sweep', () => {
    expect(sweepSucceeded(report([]))).toBe(true);
  });
  it('is false when another sweep held the guard', () => {
    expect(sweepSucceeded(report([], true))).toBe(false);
  });
  it.each(['held', 'failed', 'slot-unknown'] as const)(
    'is false when one lease is %s',
    (outcome) => {
      expect(sweepSucceeded(report(['purged', outcome]))).toBe(false);
    }
  );
});

describe('successMetricText', () => {
  it('writes the gauge with the given Unix seconds', () => {
    expect(successMetricText(1767225600)).toContain(`${REAPER_METRIC} 1767225600\n`);
  });
});
