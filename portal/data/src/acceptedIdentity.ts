/**
 * The name and address held with a document acceptance: the two claims the sign-in
 * service gave the person at the moment they accepted. The values come from the verified
 * sign-in on the server and never from a posted form; this module decides only what is stored.
 *
 * A claim that is absent, blank, longer than the limit or holding a control character is
 * stored as null. It is never a reason to refuse the acceptance, and it is never repaired into
 * a different value.
 */

/** The longest name or address held, in characters (code points), as the table's own check counts them. */
export const ACCEPTED_IDENTITY_MAX_CHARS = 200;

/** A control character anywhere in the value: none is a name's or an address's. */
const CONTROL = /\p{Cc}/u;

/** The stored form of one claim, or null when it is absent or not held. */
export function normaliseAcceptedClaim(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (CONTROL.test(trimmed)) return null;
  if (Array.from(trimmed).length > ACCEPTED_IDENTITY_MAX_CHARS) return null;
  return trimmed;
}
