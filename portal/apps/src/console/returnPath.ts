/**
 * The page to return to after a theme is saved: a path on this site only. Anything else (an absolute
 * address, a protocol-relative `//` address, a backslash or a control character) returns to the home page.
 */
export function safeReturnPath(next: string | null): string {
  if (next === null || !next.startsWith('/') || next.startsWith('//')) return '/';
  if (/[\\\u0000-\u001f\u007f]/.test(next)) return '/';
  return next;
}
