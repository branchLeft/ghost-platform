import { describe, expect, it } from 'vitest';
import { createSweegoWaits } from '../../src/sweegoWaits.js';

/** A made-up clock in milliseconds: nothing here waits in real time. */
const HOUR = 60 * 60 * 1000;
const MONTH = 31 * 24 * HOUR;

function queue() {
  return createSweegoWaits({
    initialPauseMs: 1,
    maxPauseMs: 1,
    maxWaitMs: MONTH,
    maxSingleWaitMs: HOUR,
  });
}

describe('the longest wait, by mail class', () => {
  it('ends a single email at one hour from its first wait, and not before', () => {
    const waits = queue();
    waits.waited('login', 0, 'transactional');
    expect(waits.isExpired('login', HOUR - 1, 'transactional')).toBe(false);
    expect(waits.isExpired('login', HOUR, 'transactional')).toBe(true);
  });

  it('keeps a newsletter waiting for the long wait', () => {
    const waits = queue();
    waits.waited('news', 0, 'bulk');
    expect(waits.isExpired('news', HOUR, 'bulk')).toBe(false);
    expect(waits.isExpired('news', MONTH, 'bulk')).toBe(true);
  });

  it('counts the hour from the first wait, not from each later one', () => {
    const waits = queue();
    waits.waited('login', 0, 'transactional');
    waits.waited('login', 30 * 60 * 1000, 'transactional');
    expect(waits.isExpired('login', HOUR, 'transactional')).toBe(true);
  });

  it('refuses a single-email longest wait that is not positive', () => {
    expect(() =>
      createSweegoWaits({ initialPauseMs: 1, maxPauseMs: 1, maxWaitMs: 1, maxSingleWaitMs: 0 })
    ).toThrow();
  });
});
