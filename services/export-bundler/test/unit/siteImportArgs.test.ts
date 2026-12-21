import { describe, expect, it } from 'vitest';
import { args, modeOf, need, settleOf, USAGE } from '../../src/siteImportArgs.js';

describe('modeOf', () => {
  it('takes the first flag as the mode and leaves the rest to the call', () => {
    expect(modeOf(['--reset', '--promotion', 'p1'])).toEqual({
      mode: 'reset',
      rest: ['--promotion', 'p1'],
    });
    expect(modeOf(['--site-state']).mode).toBe('state');
    expect(modeOf(['--site-private']).mode).toBe('private');
  });

  it('is the import when the first word is not a mode', () => {
    expect(modeOf(['--site-url', 'https://x'])).toEqual({
      mode: 'import',
      rest: ['--site-url', 'https://x'],
    });
    expect(modeOf([]).mode).toBe('import');
  });
});

describe('args', () => {
  it('reads each name and value pair', () => {
    expect([...args(['--site-url', 'https://x', '--marker', '/m'])]).toEqual([
      ['site-url', 'https://x'],
      ['marker', '/m'],
    ]);
  });

  it('refuses a name without a dash, and a name with no value, by naming the usage', () => {
    expect(() => args(['site-url', 'https://x'])).toThrow(USAGE);
    expect(() => args(['--marker'])).toThrow(USAGE);
  });
});

describe('need', () => {
  it('gives the value, and names a missing or empty one', () => {
    const values = new Map([
      ['promotion', 'p1'],
      ['empty', ''],
    ]);
    expect(need(values, 'promotion')).toBe('p1');
    expect(() => need(values, 'absent')).toThrow('missing --absent');
    expect(() => need(values, 'empty')).toThrow('missing --empty');
  });
});

describe('settleOf', () => {
  it('is empty when no time is named, and converts seconds to milliseconds', () => {
    expect(settleOf(undefined)).toEqual({});
    expect(settleOf('90')).toEqual({ settle: { timeoutMs: 90_000, intervalMs: 1000 } });
  });

  it('refuses a time that is not a whole number of seconds of at least one', () => {
    expect(() => settleOf('0')).toThrow('--settle-seconds is not a whole number');
    expect(() => settleOf('1.5')).toThrow('--settle-seconds is not a whole number');
    expect(() => settleOf('soon')).toThrow('--settle-seconds is not a whole number');
  });
});
