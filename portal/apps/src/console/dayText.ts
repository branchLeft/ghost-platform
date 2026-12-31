const DAY = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'Europe/London',
});

/**
 * A moment shown as a day for a reader, for example "31 Dec 2026": never the machine timestamp.
 * An unreadable value shows as nothing, so the page never prints a raw value in its place.
 */
export function dayText(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : DAY.format(date);
}

/** The machine time of a moment, for the `datetime` attribute of its `<time>` element. */
export function machineTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}
