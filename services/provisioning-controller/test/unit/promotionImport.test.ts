import { describe, expect, it } from 'vitest';
import {
  ImportRefusal,
  assertImportAllowsPublish,
  buildApprovalDocument,
  firstDeployFields,
  parseImportKeyReply,
} from '../../src/promotionImport.js';

const KEY = `age1${'q'.repeat(58)}`;
const ATTEMPT = '123e4567-e89b-42d3-a456-426614174000';
const NOW = new Date('2026-12-20T10:00:00Z');
const ROW = {
  state: 'approved',
  promotionId: 'promo-abc-1',
  demoSlot: 'demo-3',
  demoId: 'd-1',
  approvalId: 'ap-1',
  approvedAt: '2026-12-20T09:00:00Z',
  consentRecordId: 'cr-1',
  consentRecordedAt: '2026-12-20T08:00:00Z',
  expiresAt: '2026-12-21T09:00:00Z',
};
const INPUT = { attemptId: ATTEMPT, recipient: KEY, now: NOW };
const PROMO = { slug: 't1', promotionId: 'promo-abc-1' };

describe('approval document', () => {
  it('is built from the row and the controller inputs only', () => {
    const doc = buildApprovalDocument(ROW, INPUT);
    expect(doc.demo_slug).toBe('demo-3');
    expect(doc.promotion_id).toBe('promo-abc-1');
    expect(doc.attempt_id).toBe(ATTEMPT);
    expect(doc.recipient).toBe(KEY);
  });

  it('refuses an incomplete row by naming the missing fields', () => {
    const short = { state: 'approved', promotionId: 'p', demoSlot: 'demo-3', demoId: 'd', approvalId: 'a', approvedAt: ROW.approvedAt };
    expect(() => buildApprovalDocument(short, INPUT)).toThrow(ImportRefusal);
    expect(() => buildApprovalDocument(short, INPUT)).toThrow(/consent_record_id/);
  });

  it('refuses a row that is not approved, a bad attempt, a bad key, and expired or future approvals', () => {
    expect(() => buildApprovalDocument({ ...ROW, state: 'pending' }, INPUT)).toThrow(/not-approved/);
    expect(() => buildApprovalDocument(ROW, { ...INPUT, attemptId: 'nope' })).toThrow(/bad-attempt/);
    expect(() => buildApprovalDocument(ROW, { ...INPUT, recipient: 'age1short' })).toThrow(/bad-key/);
    expect(() => buildApprovalDocument({ ...ROW, expiresAt: '2026-12-22T09:00:00Z' }, INPUT)).toThrow(/expired/);
    expect(() => buildApprovalDocument({ ...ROW, approvedAt: '2026-12-20T11:00:00Z' }, INPUT)).toThrow(/not-yet-approved/);
  });
});

describe('import-key reply', () => {
  it('accepts a reply that names the slug, the promotion and one key', () => {
    expect(parseImportKeyReply(`slug=t1\npromotion=promo-abc-1\npublic=${KEY}\n`, PROMO)).toBe(KEY);
  });

  it('refuses another slug, another promotion, a bare key and a malformed key', () => {
    expect(() => parseImportKeyReply(`slug=t2\npromotion=promo-abc-1\npublic=${KEY}\n`, PROMO)).toThrow(/key-slug-mismatch/);
    expect(() => parseImportKeyReply(`slug=t1\npromotion=other\npublic=${KEY}\n`, PROMO)).toThrow(/key-promotion-mismatch/);
    expect(() => parseImportKeyReply(KEY, PROMO)).toThrow(/key-slug-mismatch/);
    expect(() => parseImportKeyReply('slug=t1\npromotion=promo-abc-1\npublic=age1bad\n', PROMO)).toThrow(/key-unreadable/);
  });
});

describe('publication gate (import-status)', () => {
  it('goes on only on passed for this slug and promotion', () => {
    expect(() => assertImportAllowsPublish('slug=t1\npromotion=promo-abc-1\nstate=passed\n', PROMO)).not.toThrow();
    expect(() => assertImportAllowsPublish('slug=t1\npromotion=promo-abc-1\nstate=awaiting\n', PROMO)).toThrow(/import-awaiting/);
    expect(() => assertImportAllowsPublish('slug=t1\npromotion=promo-abc-1\nstate=failed\n', PROMO)).toThrow(/import-not-passed/);
    expect(() => assertImportAllowsPublish('', PROMO)).toThrow(/status-unreadable/);
    expect(() => assertImportAllowsPublish('slug=t1\npromotion=other\nstate=passed\n', PROMO)).toThrow(/status-mismatch/);
  });

  it('for a direct sign-up needs record=none, and any record refuses', () => {
    const direct = { slug: 't1', promotionId: undefined };
    expect(() => assertImportAllowsPublish('record=none\n', direct)).not.toThrow();
    expect(() => assertImportAllowsPublish('record=awaiting\n', direct)).toThrow(/direct-sign-up-has-record/);
    expect(() => assertImportAllowsPublish('state=passed\n', direct)).toThrow(/direct-sign-up-has-record/);
  });
});

describe('first deploy fields', () => {
  it('carries the promotion id only for a promotion', () => {
    expect(firstDeployFields(undefined)).toEqual({});
    expect(firstDeployFields('promo-abc-1')).toEqual({ promotion_id: 'promo-abc-1' });
  });
});
