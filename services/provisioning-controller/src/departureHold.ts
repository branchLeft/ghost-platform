/**
 * The wait between a departing customer's final export and the first removal.
 *
 * The owner's ruling of 26 Dec on #4481: a leaving site and its pictures are kept 30 days. The
 * wait is counted from the moment the export was taken, because that is when the customer's copy
 * of their data exists. Nothing here reads a clock or a store: the caller passes both moments, so
 * the rule is one pure, testable function.
 */

export const DEPARTURE_HOLD_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export type DepartureHold =
  | { readonly state: 'no-export' }
  | { readonly state: 'held'; readonly until: Date }
  | { readonly state: 'may-remove' };

function checkDate(value: Date, name: string): number {
  const ms = value.getTime();
  if (Number.isNaN(ms)) throw new RangeError(`${name} is not a valid date`);
  return ms;
}

/**
 * `exportTakenAt` is the recorded moment the final export was written, or `undefined` when none
 * was. Removal may start only once `DEPARTURE_HOLD_DAYS` have passed since that moment. An export
 * recorded later than `now` is held, so clock skew can never shorten the wait.
 */
export function departureHold(exportTakenAt: Date | undefined, now: Date): DepartureHold {
  const nowMs = checkDate(now, 'now');
  if (exportTakenAt === undefined) return { state: 'no-export' };
  const untilMs = departureHoldEnd(exportTakenAt).getTime();
  if (nowMs >= untilMs) return { state: 'may-remove' };
  return { state: 'held', until: new Date(untilMs) };
}

/** The moment the wait counted from this export ends: the first moment removal may start. */
export function departureHoldEnd(exportTakenAt: Date): Date {
  const takenMs = checkDate(exportTakenAt, 'exportTakenAt');
  return new Date(takenMs + DEPARTURE_HOLD_DAYS * DAY_MS);
}
