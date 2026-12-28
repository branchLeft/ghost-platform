/**
 * The promotion import's controller-side rules (workspace#5355; the contract is the lead's
 * promotion-contract.md, "Tenant host" section). Pure: no port, no clock but the one passed in, no
 * transport. The steps that send these to a host are built on them.
 *
 * - The approval document is built only from the approved promotion's row. A field the row does
 *   not carry is refused by name; nothing is invented and nothing is taken from a caller.
 * - The one-time key is accepted only when the tenant host names the same slug and promotion it
 *   was asked for, and carries a well-formed age recipient.
 * - Publication is allowed only on the host's `passed` answer for this slug and promotion. For a
 *   direct sign-up the host must answer that there is no record; any record refuses.
 *
 * Errors carry a fixed reason and, where a row is incomplete, field names. Never a value.
 */

/** The steps this module serves, in the order the plan runs them. */
export const IMPORT_STEP_IDS = [
  'import-key',
  'export-demo',
  'import-promotion',
  'confirm-import-status',
] as const;

/** The fields the approval document carries, in the contract's order. Exactly these, none empty. */
export const APPROVAL_DOCUMENT_FIELDS = [
  'demo_slug',
  'demo_id',
  'promotion_id',
  'attempt_id',
  'consent_record_id',
  'consent_recorded_at',
  'approval_id',
  'approved_at',
  'recipient',
  'expires_at',
] as const;

/** An approval is good for at most this long after the owner gave it (the demo host's own limit). */
export const MAX_APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

const DEMO_SLOT = /^demo-[0-9]{1,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGE_RECIPIENT = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

/**
 * The approved promotion's row as the portal holds it. Optional fields are the ones the row does
 * not carry today; the builder refuses on each one by name (see the report: consent and expiry).
 */
export interface ApprovedPromotionRow {
  readonly state: string;
  readonly promotionId?: string;
  readonly demoSlot?: string;
  readonly demoId?: string;
  readonly approvalId?: string;
  readonly approvedAt?: string;
  readonly consentRecordId?: string;
  readonly consentRecordedAt?: string;
  readonly expiresAt?: string;
}

/** A refusal with a fixed reason, and for an incomplete row the names of the fields it lacks. */
export class ImportRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly fields: readonly string[] = []
  ) {
    super(
      `promotion import refused: ${reason}${fields.length === 0 ? '' : ` (${fields.join(', ')})`}`
    );
    this.name = 'ImportRefusal';
  }
}

export interface ApprovalDocument {
  readonly demo_slug: string;
  readonly demo_id: string;
  readonly promotion_id: string;
  readonly attempt_id: string;
  readonly consent_record_id: string;
  readonly consent_recorded_at: string;
  readonly approval_id: string;
  readonly approved_at: string;
  readonly recipient: string;
  readonly expires_at: string;
}

/** What the controller adds to the row: a new attempt per run, and the one-time public key. */
export interface AttemptInput {
  readonly attemptId: string;
  readonly recipient: string;
  readonly now: Date;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function instant(value: string, field: string): Date {
  if (!INSTANT.test(value)) throw new ImportRefusal('bad-instant', [field]);
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new ImportRefusal('bad-instant', [field]);
  return at;
}

/**
 * The approval document, built from the row alone. The attempt and the recipient come from the
 * controller; nothing else is accepted from the caller.
 *
 * Throws `ImportRefusal` for a row that is not approved, a row missing a field (named), an attempt
 * id that is not a UUID, a recipient that is not one age key, an instant that is malformed, an
 * approval in the future, consent after approval, or an expiry that has passed or is more than
 * `MAX_APPROVAL_WINDOW_MS` after the approval.
 */
export function buildApprovalDocument(
  row: ApprovedPromotionRow,
  input: AttemptInput
): ApprovalDocument {
  if (row.state !== 'approved') throw new ImportRefusal('not-approved');
  const missing: string[] = [];
  if (row.demoSlot === undefined) missing.push('demo_slug');
  if (row.demoId === undefined) missing.push('demo_id');
  if (row.promotionId === undefined) missing.push('promotion_id');
  if (row.consentRecordId === undefined) missing.push('consent_record_id');
  if (row.consentRecordedAt === undefined) missing.push('consent_recorded_at');
  if (row.approvalId === undefined) missing.push('approval_id');
  if (row.approvedAt === undefined) missing.push('approved_at');
  if (row.expiresAt === undefined) missing.push('expires_at');
  if (missing.length > 0) throw new ImportRefusal('row-incomplete', missing);
  // Narrowed above: every optional field is set here.
  const demoSlot = row.demoSlot as string;
  const promotionId = row.promotionId as string;
  if (!DEMO_SLOT.test(demoSlot)) throw new ImportRefusal('bad-field', ['demo_slug']);
  if (!UUID.test(input.attemptId)) throw new ImportRefusal('bad-attempt');
  if (!AGE_RECIPIENT.test(input.recipient)) throw new ImportRefusal('bad-key');

  const approvedAt = instant(row.approvedAt as string, 'approved_at');
  const consentAt = instant(row.consentRecordedAt as string, 'consent_recorded_at');
  const expiresAt = instant(row.expiresAt as string, 'expires_at');
  if (approvedAt.getTime() > input.now.getTime()) throw new ImportRefusal('not-yet-approved');
  if (consentAt.getTime() > approvedAt.getTime()) throw new ImportRefusal('bad-document');
  if (
    expiresAt.getTime() <= input.now.getTime() ||
    expiresAt.getTime() - approvedAt.getTime() > MAX_APPROVAL_WINDOW_MS
  ) {
    throw new ImportRefusal('expired');
  }

  return {
    demo_slug: demoSlot,
    demo_id: row.demoId as string,
    promotion_id: promotionId,
    attempt_id: input.attemptId,
    consent_record_id: row.consentRecordId as string,
    consent_recorded_at: row.consentRecordedAt as string,
    approval_id: row.approvalId as string,
    approved_at: row.approvedAt as string,
    recipient: input.recipient,
    expires_at: row.expiresAt as string,
  };
}

/** The `key=value` lines of a host's answer. A line with no `=` is ignored. */
function fieldsOf(stdout: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) found.set(line.slice(0, at), line.slice(at + 1));
  }
  return found;
}

/**
 * The one-time public key from `import-key`. Accepted only when the host names the slug and the
 * promotion it was asked for, and the key is one well-formed age recipient.
 */
export function parseImportKeyReply(
  stdout: string,
  expect: { readonly slug: string; readonly promotionId: string }
): string {
  const found = fieldsOf(stdout);
  if (found.get('slug') !== expect.slug) throw new ImportRefusal('key-slug-mismatch');
  if (found.get('promotion') !== expect.promotionId) {
    throw new ImportRefusal('key-promotion-mismatch');
  }
  const key = found.get('public');
  if (key === undefined || !AGE_RECIPIENT.test(key)) throw new ImportRefusal('key-unreadable');
  return key;
}

/**
 * Publication's gate, read from the host's `import-status` answer. A promotion needs `state=passed`
 * for this slug and promotion; a direct sign-up needs `record=none` and any record refuses.
 * Anything else, including an answer the controller cannot read, refuses.
 */
export function assertImportAllowsPublish(
  stdout: string,
  expect: {
    readonly slug: string;
    readonly promotionId: string | undefined;
  }
): void {
  const found = fieldsOf(stdout);
  if (expect.promotionId === undefined) {
    if (found.get('record') === 'none') return;
    if (found.has('record') || found.has('state')) {
      throw new ImportRefusal('direct-sign-up-has-record');
    }
    throw new ImportRefusal('status-unreadable');
  }
  if (found.get('slug') === undefined || found.get('promotion') === undefined) {
    throw new ImportRefusal('status-unreadable');
  }
  if (found.get('slug') !== expect.slug || found.get('promotion') !== expect.promotionId) {
    throw new ImportRefusal('status-mismatch');
  }
  const state = found.get('state');
  if (state === 'passed') return;
  if (state === 'awaiting') throw new ImportRefusal('import-awaiting');
  if (state === undefined) throw new ImportRefusal('status-unreadable');
  throw new ImportRefusal('import-not-passed');
}

/**
 * The first deploy's request fields. A site made for a promotion carries its promotion id, so the
 * host can write its `awaiting import` record before Ghost first starts. A direct sign-up carries
 * none.
 */
export function firstDeployFields(promotionId: string | undefined): {
  readonly promotion_id?: string;
} {
  if (promotionId === undefined) return {};
  if (promotionId.trim() === '') throw new ImportRefusal('bad-field', ['promotion_id']);
  return { promotion_id: promotionId };
}
