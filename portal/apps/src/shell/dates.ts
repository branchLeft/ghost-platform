/**
 * The one format a date reads in, on every page the shells render.
 *
 * Decided: until the owner sets the copy's format (placeholder DATE_FORMAT, set
 * in the owner's review of the copy), a date reads as day, short month, year, then the time in
 * UTC, for example "15 Jan 2027, 12:00 UTC". It is always UTC, so a reader in
 * any zone sees the same figure. The machine form stays in the `datetime`
 * attribute of the `<time>` element, which is ISO 8601 and never shown.
 */
export const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
  timeZoneName: 'short',
};

const formatter = new Intl.DateTimeFormat('en-GB', DATE_FORMAT);

/** The words a date reads as. Its output holds no markup characters. */
export function formatDate(value: Date): string {
  return formatter.format(value);
}

/** A date as a `<time>` element: the words shown, the ISO form in `datetime`. */
export function timeElement(value: Date): string {
  return `<time datetime="${value.toISOString()}">${formatDate(value)}</time>`;
}
