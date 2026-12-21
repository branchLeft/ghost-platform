/**
 * The promotion import's controller-side rules (workspace#5355; the contract is the lead's
 * promotion-contract.md). Pure: no port, no transport. The steps that send these are built on them.
 *
 * - The promotion's one record is the controller's own promotion request (`request_id` is the
 *   promotion id). The approval document is filled from that record only; a field it lacks is
 *   refused by name, never invented and never taken from a caller.
 * - The one-time key is the one public key the tenant host prints (shared-infra#1661 prints that alone).
 * - Publication goes on only on `passed` for this promotion; the host's answer is
 *   `state=<none|awaiting|passed> [promotion=<id>]` on one line.
 * - Every field name and format is what shared-infra#1660 and #1661 really accept: the contract
 *   tests run what is built here through rules copied from those two programs.
 *
 * Errors carry a fixed reason and, where a field is missing, its name. Never a value.
 */

import { createHash } from 'node:crypto';

/** The steps this module serves, in plan order. The other steps of the order are plan steps only. */
export const IMPORT_STEP_IDS = [
  'check-promotion',
  'import-key',
  'drain-demo',
  'export-demo',
  'import-promotion',
  'confirm-import-status',
] as const;

/** The fields the approval document carries, in the contract's order. Exactly these, none empty. */
export const APPROVAL_DOCUMENT_FIELDS = [
  'slug',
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
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const AGE_RECIPIENT = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;
/** A time as the store writes it (milliseconds allowed); it goes out as whole seconds. */
const INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?Z$/;
/** The demo host's rule for a promotion id (export_entry.py) and the tenant host's (tenant entry): both must take it. */
const PROMOTION_ID_DEMO = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const PROMOTION_ID_TENANT = /^[a-z0-9][a-z0-9-]{0,62}$/;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._#/:-]{0,127}$/;
const TENANT_SLUG = /^[a-z]([a-z0-9-]{0,24}[a-z0-9])?$/;
const SITE_URL = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/;
const HEADER_LIMIT = 1024;

/** Whether a promotion id is one both host programs accept. */
export const isPromotionId = (value: string): boolean =>
  PROMOTION_ID_DEMO.test(value) && PROMOTION_ID_TENANT.test(value);

/** Whether a name is one the tenant host takes as a slug. */
export const isTenantSlug = (value: string): boolean => TENANT_SLUG.test(value);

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
  readonly consent?: {
    readonly id: string;
    readonly recorded_at: string;
    readonly wording_version: string;
  } | null;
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
  if (consent === null || consent === undefined)
    throw new ImportRefusal('consent-missing', ['consent']);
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
  readonly slug: string;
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

/** A time read from the record, as a Date and as the whole-second text that goes out. */
function instant(value: string, field: string): { at: Date; text: string } {
  const match = INSTANT.exec(value);
  if (match === null) throw new ImportRefusal('bad-instant', [field]);
  const text = `${match[1]}Z`;
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) throw new ImportRefusal('bad-instant', [field]);
  return { at, text };
}

/** What the record alone says, checked whole: the approval, its consent, every identifier. */
export interface CheckedRecord {
  readonly approvalId: string;
  readonly approvedAt: { at: Date; text: string };
  readonly consentId: string;
  readonly consentAt: { at: Date; text: string };
}

/**
 * Everything about a promotion request that can refuse it before anything is deployed or closed.
 * Throws `ImportRefusal`: `not-approved`; `row-incomplete` naming `approval`; `consent-missing`
 * naming `consent`; `bad-field` naming the field; `bad-instant`; `bad-document` (consent after approval).
 */
export function checkPromotionRecord(record: PromotionRecord): CheckedRecord {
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
  if (!isPromotionId(record.request_id)) throw new ImportRefusal('bad-field', ['promotion_id']);
  if (!RECORD_ID.test(record.demo_id)) throw new ImportRefusal('bad-field', ['demo_id']);
  if (!RECORD_ID.test(record.approval.approval_id))
    throw new ImportRefusal('bad-field', ['approval_id']);
  if (!RECORD_ID.test(consent.id)) throw new ImportRefusal('bad-field', ['consent_record_id']);
  const approvedAt = instant(record.approval.approved_at, 'approved_at');
  const consentAt = instant(consent.recorded_at, 'consent_recorded_at');
  if (consentAt.at.getTime() > approvedAt.at.getTime()) throw new ImportRefusal('bad-document');
  return { approvalId: record.approval.approval_id, approvedAt, consentId: consent.id, consentAt };
}

/**
 * The approval document, built from the promotion record and the attempt inputs only. The expiry
 * is the earlier of 24 hours from now and 24 hours from the approval. Every time goes out as whole
 * seconds (the demo host refuses milliseconds).
 *
 * Throws `ImportRefusal`: what `checkPromotionRecord` throws, and `bad-field` (`slug`), `bad-attempt`,
 * `bad-key`, `not-yet-approved`, `expired` (the approval is more than 24 hours old).
 */
export function buildApprovalDocument(
  record: PromotionRecord,
  input: AttemptInput
): ApprovalDocument {
  const checked = checkPromotionRecord(record);
  if (!DEMO_SLOT.test(input.demoSlot)) throw new ImportRefusal('bad-field', ['slug']);
  if (!ATTEMPT.test(input.attemptId)) throw new ImportRefusal('bad-attempt');
  if (!AGE_RECIPIENT.test(input.recipient)) throw new ImportRefusal('bad-key');

  // Whole seconds, rounded down, so a time never moves later than it was.
  const now = Math.floor(input.now.getTime() / 1000) * 1000;
  const approved = checked.approvedAt.at.getTime();
  if (approved > now) throw new ImportRefusal('not-yet-approved');
  const windowEnd = approved + MAX_APPROVAL_WINDOW_MS;
  if (windowEnd <= now) throw new ImportRefusal('expired');
  const expiresAt = new Date(Math.min(now + MAX_APPROVAL_WINDOW_MS, windowEnd));

  return {
    slug: input.demoSlot,
    demo_id: record.demo_id,
    promotion_id: record.request_id,
    attempt_id: input.attemptId,
    consent_record_id: checked.consentId,
    consent_recorded_at: checked.consentAt.text,
    approval_id: checked.approvalId,
    approved_at: checked.approvedAt.text,
    recipient: input.recipient,
    expires_at: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
}

/**
 * The one-time public key from `import-key`: the host prints the key alone, one line. Anything
 * else is refused unread.
 */
export function parseImportKeyReply(stdout: string): string {
  const lines = stdout.split('\n');
  const key = lines[0] ?? '';
  if (lines.length !== 2 || lines[1] !== '' || !AGE_RECIPIENT.test(key)) {
    throw new ImportRefusal('key-unreadable');
  }
  return key;
}

/** What the tenant host's `import-status` says about the record for a slug. */
/** `publishing`: the host was told publishing has begun (`import-publishing`); its record never moves back. */
export type ImportState = 'none' | 'awaiting' | 'passed' | 'publishing';

/**
 * Reads `state=none`, or `state=<awaiting|passed|publishing> promotion=<id>`, on one line. A reply of any
 * other shape is unreadable, and a record for another promotion is a mismatch: both are refused.
 */
export function parseImportStatus(stdout: string, promotionId: string): ImportState {
  const lines = stdout.split('\n');
  if (lines.length !== 2 || lines[1] !== '') throw new ImportRefusal('status-unreadable');
  const words = (lines[0] ?? '').split(' ');
  if (words.length === 1 && words[0] === 'state=none') return 'none';
  const state = words[0];
  const promotion = words[1];
  if (
    words.length !== 2 ||
    (state !== 'state=awaiting' && state !== 'state=passed' && state !== 'state=publishing') ||
    promotion === undefined ||
    !promotion.startsWith('promotion=')
  ) {
    throw new ImportRefusal('status-unreadable');
  }
  if (promotion.slice('promotion='.length) !== promotionId)
    throw new ImportRefusal('status-mismatch');
  return state === 'state=passed'
    ? 'passed'
    : state === 'state=publishing'
      ? 'publishing'
      : 'awaiting';
}

/**
 * Publication's gate, from the host's `import-status` answer. A promotion needs `passed` for this
 * promotion; a direct sign-up needs `state=none`, and any record refuses. Anything else, including
 * an answer the controller cannot read, refuses.
 */
export function assertImportAllowsPublish(
  stdout: string,
  expect: { readonly promotionId: string | undefined }
): void {
  if (expect.promotionId === undefined) {
    if (stdout === 'state=none\n') return;
    if (stdout.startsWith('state=')) throw new ImportRefusal('direct-sign-up-has-record');
    throw new ImportRefusal('status-unreadable');
  }
  const state = parseImportStatus(stdout, expect.promotionId);
  if (state === 'passed' || state === 'publishing') return;
  throw new ImportRefusal(state === 'awaiting' ? 'import-awaiting' : 'import-none');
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

/** What the export names of its bundle: a whole size within the ceiling and a sha256, or it is refused. */
export function checkBundleNamed(named: {
  readonly length: number;
  readonly sha256: string;
}): void {
  if (!Number.isInteger(named.length) || named.length <= 0 || named.length > MAX_BUNDLE_BYTES) {
    throw new ImportRefusal('bundle-length');
  }
  if (!/^[0-9a-f]{64}$/.test(named.sha256)) throw new ImportRefusal('bundle-sha256');
}

/** The tenant host's attempt pattern: one try at one promotion's import. */
export const TENANT_ATTEMPT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The first line of the import stream, the fields the tenant host reads (`IMPORT_HEADER_KEYS`). */
export function importHeaderLine(fields: {
  readonly promotionId: string;
  readonly attempt: string;
  readonly colour: 'a' | 'b';
  readonly demoOrigin: string;
  /** The size and sha256 the export named; the tenant host checks the stream against them before it decrypts anything. */
  readonly named: { readonly length: number; readonly sha256: string };
}): string {
  if (!PROMOTION_ID_TENANT.test(fields.promotionId))
    throw new ImportRefusal('bad-field', ['promotion']);
  if (!SITE_URL.test(fields.demoOrigin)) throw new ImportRefusal('bad-field', ['demo_origin']);
  checkBundleNamed(fields.named);
  if (!TENANT_ATTEMPT.test(fields.attempt)) throw new ImportRefusal('bad-field', ['attempt']);
  const header = {
    promotion: fields.promotionId,
    attempt: fields.attempt,
    colour: fields.colour,
    demo_origin: fields.demoOrigin,
    sha256: fields.named.sha256,
    length: fields.named.length,
  };
  const line = `${JSON.stringify(header)}\n`;
  if (Buffer.byteLength(line, 'utf8') > HEADER_LIMIT)
    throw new ImportRefusal('bad-field', ['header']);
  return line;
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
