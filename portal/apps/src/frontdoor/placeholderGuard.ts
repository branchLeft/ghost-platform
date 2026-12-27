// Capitals joined by "_" (`ACCOUNT_HEADING`); a name such as `CIC` is finished words.
const SLOT = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

/** Unfilled slot names in a rendered page, sorted and unique. Names only, never values. */
export function unfilledSlots(html: string): string[] {
  return [...new Set(Array.from(html.matchAll(SLOT), (match) => match[0]))].sort();
}
