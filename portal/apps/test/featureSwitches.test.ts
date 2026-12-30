import { describe, expect, it } from 'vitest';
import { FEATURE_SWITCHES, isFeatureOn, parseEarlyList } from '../src/tenant/featureSwitches.js';

const SWITCHES = [{ id: 'new-thing', audience: 'early' as const, what: 'a test feature' }];

describe('parseEarlyList', () => {
  it('reads one subject per line, ignoring blanks and comments', () => {
    const list = parseEarlyList('# early\nsub-a\n\n  sub-b  \r\n');
    expect([...list].sort()).toEqual(['sub-a', 'sub-b']);
  });
});

describe('isFeatureOn', () => {
  it('refuses a feature id that is not in the switch list', () => {
    expect(() => isFeatureOn('no-such', { subject: 'sub-a' }, new Set(), SWITCHES)).toThrow(
      'UNKNOWN_FEATURE: no-such'
    );
  });

  it('is on only for a person on the early list', () => {
    const early = new Set(['sub-a']);
    expect(isFeatureOn('new-thing', { subject: 'sub-a' }, early, SWITCHES)).toBe(true);
    expect(isFeatureOn('new-thing', { subject: 'sub-b' }, early, SWITCHES)).toBe(false);
  });

  it('ships with no switches, so no feature is held back yet', () => {
    expect(FEATURE_SWITCHES.length).toBe(0);
  });
});
