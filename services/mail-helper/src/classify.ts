// Pure checks on one message: which of the two kinds it is, and whether the recipient is one plain address.
// Nothing here reads a database or the network. Unknown shapes are refused, never guessed at.

export interface ShapeParts {
  subject: string;
  text?: string;
  html?: string;
}

export type ShapeKind = 'staff_reset' | 'staff_device_code';

export type RefuseReason =
  | 'shape_unknown'
  | 'recipient_count'
  | 'recipient_not_ascii'
  | 'recipient_malformed'
  | 'recipient_not_staff'
  | 'message_unparseable'
  | 'from_missing';

export type ShapeVerdict = { ok: true; kind: ShapeKind } | { ok: false; reason: 'shape_unknown' };

const DEVICE_SUBJECT = /^\d{6} is your Ghost sign in verification code$/;
const HREF = /href\s*=\s*["']([^"']+)["']/gi;
const BARE_URL = /https?:\/\/[^\s<>"']+/gi;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every link in the text and HTML parts, with trailing sentence punctuation removed from bare URLs. */
export function extractLinks(parts: ShapeParts): string[] {
  const found = new Set<string>();
  for (const body of [parts.html ?? '', parts.text ?? '']) {
    for (const m of body.matchAll(HREF)) found.add(m[1]!);
    for (const m of body.matchAll(BARE_URL)) found.add(m[0].replace(/[.,;)]+$/, ''));
  }
  return [...found];
}

/**
 * The narrowest test for the two kinds allowed before a key.
 * - staff_reset: exactly one link is this site's set-password link (`<site>/ghost/reset/<token>/`).
 *   The subject is not read, so a translated subject still passes.
 * - staff_device_code: the subject is the six-digit English device code line and no link goes to /members/.
 * Recipient checks (staff row) are the caller's job; this only sees the shape.
 */
export function classifyShape(parts: ShapeParts, siteUrl: string): ShapeVerdict {
  const links = extractLinks(parts);
  const resetLink = new RegExp(`^${escapeRegExp(siteUrl)}/ghost/reset/[A-Za-z0-9_-]+/$`);
  const resetLinks = links.filter((l) => resetLink.test(l));
  if (resetLinks.length === 1) return { ok: true, kind: 'staff_reset' };

  const membersLink = links.some((l) => l.includes('/members/'));
  if (DEVICE_SUBJECT.test(parts.subject) && !membersLink) {
    return { ok: true, kind: 'staff_device_code' };
  }
  return { ok: false, reason: 'shape_unknown' };
}

export type RecipientVerdict = { ok: true; address: string } | { ok: false; reason: RefuseReason };

const NON_ASCII = /[^\x00-\x7f]/;
const ONE_ADDRESS = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** One plain ASCII address, lower-cased. Whether it is a staff row is checked against the database by the caller. */
export function checkRecipient(raw: string): RecipientVerdict {
  if (NON_ASCII.test(raw)) return { ok: false, reason: 'recipient_not_ascii' };
  const lower = raw.toLowerCase();
  if (!ONE_ADDRESS.test(lower)) return { ok: false, reason: 'recipient_malformed' };
  return { ok: true, address: lower };
}
