/**
 * True for a recipient on the reserved test class: a well-formed address whose
 * top-level domain is `.invalid` (RFC 2606, RFC 6761), which no relay delivers.
 *
 * This mirrors the predicate in the broker package (`isReservedTestAddress`).
 * The two packages share no code, so the rule is written in both places and
 * must be kept in step: the same local-part pattern and the same TLD test.
 */
const RESERVED_TLD = 'invalid';
const LOCAL_PART = /^[a-z0-9._+-]+$/;

export function isReservedTestRecipient(address: string): boolean {
  const normalised = address.trim().toLowerCase();
  const parts = normalised.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (local === undefined || domain === undefined) return false;
  if (!LOCAL_PART.test(local)) return false;
  const labels = domain.split('.');
  if (labels.some((label) => label === '')) return false;
  return labels[labels.length - 1] === RESERVED_TLD && labels.length >= 2;
}
