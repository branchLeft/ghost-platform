/**
 * The reserved test address class: an address on `.invalid` (RFC 2606, RFC 6761),
 * which nobody can register or route. Where the portal treats it differently,
 * the difference only removes capability or reopens a claim; the rules are in
 * the data README ("The waiting list" and "One open request per verified address").
 */
const RESERVED_TOP_LEVEL = 'invalid';

/**
 * Whether the address is in the class: its last label is `invalid`. A trailing
 * dot, an empty label, a second `@` or a name that only contains the word is not.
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
