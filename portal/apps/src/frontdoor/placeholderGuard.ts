import { escapeHtml } from '../shell/html.js';

// Capitals joined by "_" (`ACCOUNT_HEADING`); a name such as `CIC` is finished words.
const SLOT = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

/** Unfilled slot names in a rendered page, sorted and unique. Names only, never values. */
export function unfilledSlots(html: string): string[] {
  return [...new Set(Array.from(html.matchAll(SLOT), (match) => match[0]))].sort();
}

/**
 * A word a visitor typed, or a stored value they entered, escaped for a page. Its `_` is written
 * as `&#95;`, so an answer such as `AB_CD` is never read as an unfilled slot. Browsers decode it
 * back to `_` in text, attributes and form posts alike. Owner copy is never passed through here:
 * its placeholders must stay visible to the guard.
 */
export function echoed(value: string): string {
  return escapeHtml(value).replaceAll('_', '&#95;');
}
