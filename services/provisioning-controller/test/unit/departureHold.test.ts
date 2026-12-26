import { describe, expect, it } from 'vitest';
import { DEPARTURE_HOLD_DAYS, departureHold } from '../../src/departureHold.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const TAKEN = new Date('2026-12-26T10:00:00.000Z');

describe('departureHold: the wait between the final export and the first removal', () => {
  it('is 30 days, the owner’s ruling of 26 Dec on #4481', () => {
    expect(DEPARTURE_HOLD_DAYS).toBe(30);
  });

  it('has no removal to wait for when no export was recorded', () => {
    expect(departureHold(undefined, TAKEN)).toEqual({ state: 'no-export' });
  });

  it('holds removal until 30 days after the export was taken, and says when', () => {
    const now = new Date(TAKEN.getTime() + 29 * DAY_MS + 23 * 60 * 60 * 1000);
    expect(departureHold(TAKEN, now)).toEqual({
      state: 'held',
      until: new Date(TAKEN.getTime() + 30 * DAY_MS),
    });
  });

  it('allows removal at the exact moment 30 days have passed', () => {
    const now = new Date(TAKEN.getTime() + 30 * DAY_MS);
    expect(departureHold(TAKEN, now)).toEqual({ state: 'may-remove' });
  });

  it('allows removal after 30 days', () => {
    const now = new Date(TAKEN.getTime() + 31 * DAY_MS);
    expect(departureHold(TAKEN, now)).toEqual({ state: 'may-remove' });
  });

  it('holds when the export is recorded as later than now (clock skew never shortens the wait)', () => {
    const now = new Date(TAKEN.getTime() - 60 * 1000);
    expect(departureHold(TAKEN, now).state).toBe('held');
  });

  it('refuses an invalid date rather than guessing', () => {
    expect(() => departureHold(new Date('not a date'), TAKEN)).toThrow(RangeError);
    expect(() => departureHold(TAKEN, new Date('not a date'))).toThrow(RangeError);
  });
});
