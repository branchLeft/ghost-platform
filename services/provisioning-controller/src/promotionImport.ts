/**
 * The promotion import's controller-side rules (workspace#5355; the contract is the lead's
 * promotion-contract.md). Pure: no port, no transport. The steps that send these are built on them.
 *
 * - The promotion's one record is the controller's own promotion request (`request_id` is the
 *   promotion id). The approval document is filled from that record only; a field it lacks is
 *   refused by name, never invented and never taken from a caller.
 * - The one-time key is accepted only when the tenant host names this slug and promotion.
 * - Publication goes on only on `passed` for a promotion, or `record=none` for a direct sign-up.
 *
 * Errors carry a fixed reason and, where a field is missing, its name. Never a value.
 */

import { createHash } from 'node:crypto';

/** The steps this module serves, in plan order. The other steps of the order are plan steps only. */
export const IMPORT_STEP_IDS = [
  'import-key',
  'drain-demo',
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

/** An approval is good for at most this long after the owner gave it, and an attempt at most this long. */
export const MAX_APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The largest encrypted bundle the tenant host will take (its own ceiling, `MAX_BUNDLE_BYTES`). */
export const MAX_BUNDLE_BYTES = 512 * 1024 * 1024;

const DEMO_SLOT = /^demo-[0-9]{1,2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AGE_RECIPIENT = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * The controller's promotion request, as the approval needs it. `consent` is recorded with the
 * customer's upgrade request by another change; until it is on the record, the approval is refused.
 */
export interface PromotionRecord {
  /** The promotion's id: the request's own id. */
  readonly request_id: string;
  readonly tenant_id: string;
  readonly demo_id: string;
  readonly state: string;
  readonly approval: { readonly approval_id: string; readonly approved_at: string } | null;
  readonly consent?:
    | { readonly id: string; readonly recorded_at: string; readonly wording_version: string }
    | null;
}

/** A refusal with a fixed reason, and the names of any fields it concerns. */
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

/**
 * The consent a promotion request carries, in the shape the provisioning API stores it (#1531):
 * the customer's consent id, the time it was recorded, and the version of the words shown.
 */
export interface StoredConsent {
  readonly id: string;
  readonly recorded_at: string;
  readonly wording_version: string;
}

/** A stored promotion request, as the controller's store holds it: consent is `null` or absent until recorded. */
export interface StoredPromotionRequest {
  readonly request_id: string;
  readonly tenant_id: string;
  readonly demo_id: string;
  readonly state: string;
  readonly approval: { readonly approval_id: string; readonly approved_at: string } | null;
  readonly consent?: StoredConsent | null;
}

/**
 * The approval's record, read from the stored request. A request with no consent on it is refused
 * by name: the approval document is never filled for a customer who did not consent.
 */
export function promotionRecordOf(request: StoredPromotionRequest): PromotionRecord {
  const consent = request.consent;
  if (consent === null || consent === undefined) throw new ImportRefusal('consent-missing', ['consent']);
  return {
    request_id: request.request_id,
    tenant_id: request.tenant_id,
    demo_id: request.demo_id,
    state: request.state,
    approval: request.approval,
    consent,
  };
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

/** What the controller adds to the record: the demo's slug (read by demo id), a new attempt, the one-time key. */
export interface AttemptInput {
  readonly demoSlot: string;
  readonly attemptId: string;
  readonly recipient: string;
  readonly now: Date;
}

function instant(value: string, field: string): Date {
  if (!INSTANT.test(value)) throw new ImportRefusal('bad-instant', [field]);
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) throw new ImportRefusal('bad-instant', [field]);
  return at;
}

/**
 * The approval document, built from the promotion record and the attempt inputs only. The expiry
 * is the earlier of 24 hours from now and 24 hours from the approval.
 *
 * Throws `ImportRefusal`: `not-approved`; `row-incomplete` naming `approval`; `consent-missing`
 * naming `consent` when the record has none; `bad-field`, `bad-attempt`, `bad-key`; `bad-instant`;
 * `not-yet-approved`; `bad-document` (consent after approval); `expired` (the approval is more than
 * 24 hours old).
 */
export function buildApprovalDocument(
  record: PromotionRecord,
  input: AttemptInput
): ApprovalDocument {
  if (record.state !== 'approved') throw new ImportRefusal('not-approved');
  if (record.approval === null) throw new ImportRefusal('row-incomplete', ['approval']);
  const consent = record.consent;
  if (
    consent === null ||
    consent === undefined ||
    consent.id === '' ||
    consent.recorded_at === '' ||
    consent.wording_version === ''
  ) {
    throw new ImportRefusal('consent-missing', ['consent']);
  }
  if (!DEMO_SLOT.test(input.demoSlot)) throw new ImportRefusal('bad-field', ['demo_slug']);
  if (!UUID.test(input.attemptId)) throw new ImportRefusal('bad-attempt');
  if (!AGE_RECIPIENT.test(input.recipient)) throw new ImportRefusal('bad-key');

  const approvedAt = instant(record.approval.approved_at, 'approved_at');
  const consentAt = instant(consent.recorded_at, 'consent_recorded_at');
  const now = input.now.getTime();
  if (approvedAt.getTime() > now) throw new ImportRefusal('not-yet-approved');
  if (consentAt.getTime() > approvedAt.getTime()) throw new ImportRefusal('bad-document');
  const windowEnd = approvedAt.getTime() + MAX_APPROVAL_WINDOW_MS;
  if (windowEnd <= now) throw new ImportRefusal('expired');
  const expiresAt = new Date(Math.min(now + MAX_APPROVAL_WINDOW_MS, windowEnd));

  return {
    demo_slug: input.demoSlot,
    demo_id: record.demo_id,
    promotion_id: record.request_id,
    attempt_id: input.attemptId,
    consent_record_id: consent.id,
    consent_recorded_at: consent.recorded_at,
    approval_id: record.approval.approval_id,
    approved_at: record.approval.approved_at,
    recipient: input.recipient,
    expires_at: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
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
 * Publication's gate, from the host's `import-status` answer. A promotion needs `state=passed` for
 * this slug and promotion; a direct sign-up needs `record=none`, and any record refuses. Anything
 * else, including an answer the controller cannot read, refuses.
 */
export function assertImportAllowsPublish(
  stdout: string,
  expect: { readonly slug: string; readonly promotionId: string | undefined }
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
 * The bundle as the controller holds it: its length and digest must be exactly those the sender
 * named, and the length within the ceiling, before anything is decrypted or sent on.
 */
export function receiveBundle(
  bytes: Uint8Array,
  named: { readonly length: number; readonly sha256: string }
): Uint8Array {
  if (!Number.isInteger(named.length) || named.length <= 0 || named.length > MAX_BUNDLE_BYTES) {
    throw new ImportRefusal('bundle-length');
  }
  if (bytes.byteLength !== named.length) throw new ImportRefusal('bundle-length');
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== named.sha256) throw new ImportRefusal('bundle-sha256');
  return bytes;
}

/** The first line of the import stream, the fields the tenant host reads (`IMPORT_HEADER_KEYS`). */
export function importHeaderLine(fields: {
  readonly promotionId: string;
  readonly colour: 'a' | 'b';
  readonly demoOrigin: string;
  readonly bytes: Uint8Array;
}): string {
  const header = {
    promotion: fields.promotionId,
    colour: fields.colour,
    demo_origin: fields.demoOrigin,
    sha256: createHash('sha256').update(fields.bytes).digest('hex'),
    length: fields.bytes.byteLength,
  };
  return `${JSON.stringify(header)}\n`;
}

/**
 * The first deploy's request fields. A site made for a promotion carries its promotion id, so the
 * host can write its `awaiting import` record before Ghost first starts. A direct sign-up carries none.
 */
export function firstDeployFields(promotionId: string | undefined): {
  readonly promotion_id?: string;
} {
  if (promotionId === undefined) return {};
  if (promotionId.trim() === '') throw new ImportRefusal('bad-field', ['promotion_id']);
  return { promotion_id: promotionId };
}
