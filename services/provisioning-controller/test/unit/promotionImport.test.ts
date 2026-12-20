import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertImportAllowsPublish,
  buildApprovalDocument,
  firstDeployFields,
  importHeaderLine,
  parseImportKeyReply,
  receiveBundle,
  type PromotionRecord,
} from '../../src/promotionImport.js';

const KEY = `age1${'q'.repeat(58)}`;
const ATTEMPT = '123e4567-e89b-42d3-a456-426614174000';
const NOW = new Date('2026-12-20T10:00:00Z');
const RECORD: PromotionRecord = {
  request_id: 'promo-abc-1',
  tenant_id: 't-1',
  demo_id: 'd-1',
  state: 'approved',
  approval: { approval_id: 'ap-1', approved_at: '2026-12-20T09:00:00Z' },
  consent: { id: 'cr-1', recorded_at: '2026-12-20T08:00:00Z', wording_version: 'v3' },
};
const INPUT = { demoSlot: 'demo-3', attemptId: ATTEMPT, recipient: KEY, now: NOW };
const PROMO = { promotionId: 'promo-abc-1' };

describe('approval document', () => {
  it('is built from the record and the attempt inputs, with the ten contract fields', () => {
    const doc = buildApprovalDocument(RECORD, INPUT);
    expect(Object.keys(doc).sort()).toEqual(
      [
        'approval_id',
        'approved_at',
        'attempt_id',
        'consent_record_id',
        'consent_recorded_at',
        'demo_id',
        'expires_at',
        'promotion_id',
        'recipient',
        'slug',
      ].sort()
    );
    expect(doc.promotion_id).toBe('promo-abc-1');
    expect(doc.consent_record_id).toBe('cr-1');
    expect(doc.slug).toBe('demo-3');
  });

  it('expires at most 24 hours after now and after the approval', () => {
    const doc = buildApprovalDocument(RECORD, INPUT);
    expect(doc.expires_at).toBe('2026-12-21T09:00:00Z');
    expect(doc.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('refuses consent that is missing or incomplete, naming it', () => {
    expect(() => buildApprovalDocument({ ...RECORD, consent: null }, INPUT)).toThrow(
      /consent-missing/
    );
    expect(() => buildApprovalDocument({ ...RECORD, consent: undefined }, INPUT)).toThrow(
      /consent/
    );
    expect(() =>
      buildApprovalDocument(
        {
          ...RECORD,
          consent: { id: 'cr-1', recorded_at: '2026-12-20T08:00:00Z', wording_version: '' },
        },
        INPUT
      )
    ).toThrow(/consent-missing/);
  });

  it('refuses a record that is not approved, has no approval, a bad attempt or key, or a stale approval', () => {
    expect(() => buildApprovalDocument({ ...RECORD, state: 'pending' }, INPUT)).toThrow(
      /not-approved/
    );
    expect(() => buildApprovalDocument({ ...RECORD, approval: null }, INPUT)).toThrow(
      /row-incomplete/
    );
    expect(() => buildApprovalDocument(RECORD, { ...INPUT, attemptId: 'nope' })).toThrow(
      /bad-attempt/
    );
    expect(() => buildApprovalDocument(RECORD, { ...INPUT, recipient: 'age1short' })).toThrow(
      /bad-key/
    );
    expect(() =>
      buildApprovalDocument(RECORD, { ...INPUT, now: new Date('2026-12-22T00:00:00Z') })
    ).toThrow(/expired/);
    expect(() =>
      buildApprovalDocument(RECORD, { ...INPUT, now: new Date('2026-12-20T08:00:00Z') })
    ).toThrow(/not-yet-approved/);
  });
});

describe('import-key reply', () => {
  it('is the public key alone, as shared-infra#1661 prints it', () => {
    expect(parseImportKeyReply(`${KEY}\n`)).toBe(KEY);
  });

  it('refuses anything else: named fields, two lines, a malformed key, nothing', () => {
    expect(() => parseImportKeyReply(`slug=t1\npromotion=promo-abc-1\npublic=${KEY}\n`)).toThrow(
      /key-unreadable/
    );
    expect(() => parseImportKeyReply(`${KEY}\n${KEY}\n`)).toThrow(/key-unreadable/);
    expect(() => parseImportKeyReply('age1bad\n')).toThrow(/key-unreadable/);
    expect(() => parseImportKeyReply('')).toThrow(/key-unreadable/);
  });
});

describe('publication gate (import-status)', () => {
  it('goes on only on passed for this promotion', () => {
    expect(() =>
      assertImportAllowsPublish('state=passed promotion=promo-abc-1\n', PROMO)
    ).not.toThrow();
    expect(() =>
      assertImportAllowsPublish('state=awaiting promotion=promo-abc-1\n', PROMO)
    ).toThrow(/import-awaiting/);
    expect(() => assertImportAllowsPublish('state=none\n', PROMO)).toThrow(/import-none/);
    expect(() => assertImportAllowsPublish('state=failed promotion=promo-abc-1\n', PROMO)).toThrow(
      /status-unreadable/
    );
    expect(() => assertImportAllowsPublish('', PROMO)).toThrow(/status-unreadable/);
    expect(() => assertImportAllowsPublish('state=passed promotion=other\n', PROMO)).toThrow(
      /status-mismatch/
    );
  });

  it('for a direct sign-up needs state=none, and any record refuses', () => {
    const direct = { promotionId: undefined };
    expect(() => assertImportAllowsPublish('state=none\n', direct)).not.toThrow();
    expect(() => assertImportAllowsPublish('state=awaiting promotion=x\n', direct)).toThrow(
      /direct-sign-up-has-record/
    );
    expect(() => assertImportAllowsPublish('garbled\n', direct)).toThrow(/status-unreadable/);
  });
});

describe('bundle receipt and import header', () => {
  const bytes = new TextEncoder().encode('bundle');
  const sha = createHash('sha256').update(bytes).digest('hex');

  it('accepts a bundle whose length and digest are the ones named', () => {
    expect(receiveBundle(bytes, { length: bytes.byteLength, sha256: sha })).toBe(bytes);
  });

  it('refuses a length that is not the named one, and a digest that is not', () => {
    expect(() => receiveBundle(bytes, { length: bytes.byteLength + 1, sha256: sha })).toThrow(
      /bundle-length/
    );
    expect(() =>
      receiveBundle(bytes, { length: bytes.byteLength, sha256: '0'.repeat(64) })
    ).toThrow(/bundle-sha256/);
  });

  it('writes the six header fields the tenant host reads', () => {
    const line = JSON.parse(
      importHeaderLine({
        promotionId: 'promo-1',
        attempt: 'attempt-1',
        colour: 'a',
        demoOrigin: 'https://d.example.test',
        named: { length: bytes.byteLength, sha256: sha },
      })
    ) as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual([
      'attempt',
      'colour',
      'demo_origin',
      'length',
      'promotion',
      'sha256',
    ]);
    expect(line['sha256']).toBe(sha);
  });
});

describe('first deploy fields', () => {
  it('carries the promotion id only for a promotion', () => {
    expect(firstDeployFields(undefined)).toEqual({});
    expect(firstDeployFields('promo-abc-1')).toEqual({ promotion_id: 'promo-abc-1' });
  });
});
