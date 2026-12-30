import { describe, expect, it } from 'vitest';
import {
  balance,
  earnHour,
  monthIndex,
  useHour,
  type SupportHour,
} from '../src/supportHours.js';

const JAN = monthIndex(2027, 0);
const FEB = monthIndex(2027, 1);
const MAR = monthIndex(2027, 2);
const APR = monthIndex(2027, 3);

function earnMany(ids: string[], month: number): SupportHour[] {
  let hours: SupportHour[] = [];
  for (const id of ids) {
    hours = earnHour(hours, id, month).hours;
  }
  return hours;
}

describe('support hours: banking', () => {
  it('banks the first three unused hours', () => {
    const hours = earnMany(['a', 'b', 'c'], JAN);
    expect(balance(hours, JAN)).toBe(3);
  });

  it('does not bank a fourth unused hour', () => {
    const three = earnMany(['a', 'b', 'c'], JAN);
    const result = earnHour(three, 'd', FEB);
    expect(result.banked).toBe(false);
    expect(balance(result.hours, FEB)).toBe(3);
  });

  it('banks again once a used hour frees a place', () => {
    const three = earnMany(['a', 'b', 'c'], JAN);
    const afterUse = useHour(three, FEB);
    expect(afterUse.used).toBe(true);
    const result = earnHour(afterUse.hours, 'd', FEB);
    expect(result.banked).toBe(true);
    expect(balance(result.hours, FEB)).toBe(3);
  });
});

describe('support hours: use', () => {
  it('uses the oldest unused hour first', () => {
    const hours = earnMany(['jan', 'feb'], JAN);
    const later = earnHour(hours, 'feb', FEB).hours;
    const result = useHour(later, MAR);
    expect(result.used && result.usedId).toBe('jan');
  });

  it('uses nothing when no hour is in force', () => {
    const result = useHour([], JAN);
    expect(result.used).toBe(false);
  });
});

describe('support hours: three-month life', () => {
  it('an hour earned in January is in force through March and lapses in April', () => {
    const hours = earnMany(['a'], JAN);
    expect(balance(hours, JAN)).toBe(1);
    expect(balance(hours, MAR)).toBe(1);
    expect(balance(hours, APR)).toBe(0);
  });

  it('a lapsed hour does not count against the bank limit', () => {
    const hours = earnMany(['a', 'b', 'c'], JAN);
    const result = earnHour(hours, 'd', APR);
    expect(result.banked).toBe(true);
    expect(balance(result.hours, APR)).toBe(1);
  });

  it('an hour older than three months is not used', () => {
    const hours = earnMany(['old'], JAN);
    const result = useHour(hours, APR);
    expect(result.used).toBe(false);
  });
});

describe('monthIndex', () => {
  it('refuses a month outside 0 to 11', () => {
    expect(() => monthIndex(2027, 12)).toThrow(RangeError);
    expect(() => monthIndex(2027, -1)).toThrow(RangeError);
  });
});
