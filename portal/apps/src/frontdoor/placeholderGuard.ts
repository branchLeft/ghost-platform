/**
 * The front door's copy guard. A placeholder is capitals words joined by an
 * underscore (`ACCOUNT_HEADING`), so a name such as `CIC` in finished words is
 * never taken for one. Every page is checked as it leaves, so no route can show a
 * placeholder by forgetting a check, and no list of pages can go stale.
 */
const SLOT = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

/** The unfilled slot names in a rendered page, sorted and without repeats. Names only, never a value. */
export function unfilledSlots(html: string): string[] {
  return [...new Set(Array.from(html.matchAll(SLOT), (match) => match[0]))].sort();
}
