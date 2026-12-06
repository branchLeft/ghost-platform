/**
 * The reserved test address class: an address on the `.invalid` top-level
 * domain, which RFC 2606 and RFC 6761 reserve so that nobody can ever register
 * or route it. It is the one definition the portal uses, so every rule that
 * treats these addresses differently reads the same fact.
 *
 * Where a reserved address is treated differently, the difference only removes
 * capability or reopens a claim that a failed demo would reopen anyway; it
 * never gives a test identity anything a prospect lacks:
 *
 * - admission holds its request back while fewer than two slots are free, and
 *   never queues it (see `ProvisionerDb.admit`);
 * - the address's claim reopens when its demo is PURGED, so a repeated live
 *   test can ask again (the owner's ruling of 2026-12-06: `.invalid` only).
 *
 * Nobody outside our own seeding can hold such an address verified: a
 * verification mail to it is undeliverable by RFC. That is why the class
 * reaches no one else, and why a real address never matches it.
 */
const RESERVED_TOP_LEVEL = 'invalid';

/**
 * Whether the address is on the reserved test class. The address is one the
 * table could hold (lower-case, one `@`, a dotted domain); anything else is
 * not in the class. A trailing dot, an empty label or a longer name that only
 * contains the word is not the class.
 */
export function isReservedTestAddress(address: string): boolean {
  const at = address.indexOf('@');
  if (at < 1 || at !== address.lastIndexOf('@')) return false;
  const labels = address
    .slice(at + 1)
    .toLowerCase()
    .split('.');
  if (labels.length < 2 || labels.some((label) => label === '')) return false;
  return labels[labels.length - 1] === RESERVED_TOP_LEVEL;
}
