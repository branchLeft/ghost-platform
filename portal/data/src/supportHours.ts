/**
 * The support-hours ledger's rules, as pure functions over a list of hours.
 *
 * A Professional tenant earns one support hour a calendar month (UTC). An unused
 * hour banks: at most `BANK_LIMIT` unused hours are held at once, and a further
 * earned hour is not banked. A used hour is taken from the oldest unused hour
 * still in force. Each hour lasts `HOUR_LIFE_MONTHS` months from the month it was
 * earned: an hour earned in month M is in force for months M, M+1 and M+2, and
 * lapses at the start of month M+3.
 *
 * Months are whole-month indexes (`year * 12 + monthIndex0`), so no clock or
 * time zone is read here. The caller converts a UTC instant to a month index.
 */

export const BANK_LIMIT = 3;
export const HOUR_LIFE_MONTHS = 3;

/** One support hour. `usedInMonth` is null while the hour is unused. */
export interface SupportHour {
  readonly id: string;
  readonly earnedInMonth: number;
  readonly usedInMonth: number | null;
}

/** A month index for a UTC year and zero-based month: `year * 12 + month0`. */
export function monthIndex(year: number, month0: number): number {
  if (!Number.isInteger(year) || !Number.isInteger(month0) || month0 < 0 || month0 > 11) {
    throw new RangeError('month index needs an integer year and a zero-based month 0 to 11');
  }
  return year * 12 + month0;
}

/** True while an hour earned in `earnedInMonth` is still in force in `month`. */
export function isInForce(hour: SupportHour, month: number): boolean {
  return month >= hour.earnedInMonth && month < hour.earnedInMonth + HOUR_LIFE_MONTHS;
}

/** The unused hours in force in `month`, oldest earned first. */
export function unusedInForce(hours: readonly SupportHour[], month: number): SupportHour[] {
  return hours
    .filter((h) => h.usedInMonth === null && isInForce(h, month))
    .sort((a, b) => a.earnedInMonth - b.earnedInMonth);
}

/** The count of unused hours in force in `month`: the tenant's balance. */
export function balance(hours: readonly SupportHour[], month: number): number {
  return unusedInForce(hours, month).length;
}

export type EarnResult =
  | { readonly banked: true; readonly hours: SupportHour[] }
  | { readonly banked: false; readonly hours: SupportHour[] };

/**
 * Earns one hour in `month`. It is banked only while fewer than `BANK_LIMIT`
 * unused hours are in force; otherwise the hours are returned unchanged and the
 * result says it was not banked. A fourth unused hour is never banked.
 */
export function earnHour(
  hours: readonly SupportHour[],
  id: string,
  month: number
): EarnResult {
  if (unusedInForce(hours, month).length >= BANK_LIMIT) {
    return { banked: false, hours: [...hours] };
  }
  return {
    banked: true,
    hours: [...hours, { id, earnedInMonth: month, usedInMonth: null }],
  };
}

export type UseResult =
  | { readonly used: true; readonly usedId: string; readonly hours: SupportHour[] }
  | { readonly used: false; readonly hours: SupportHour[] };

/**
 * Uses one hour in `month`: the oldest unused hour in force is marked used. If
 * none is in force the hours are returned unchanged and nothing is used.
 */
export function useHour(hours: readonly SupportHour[], month: number): UseResult {
  const next = unusedInForce(hours, month)[0];
  if (next === undefined) {
    return { used: false, hours: [...hours] };
  }
  return {
    used: true,
    usedId: next.id,
    hours: hours.map((h) => (h.id === next.id ? { ...h, usedInMonth: month } : h)),
  };
}
