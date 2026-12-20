import { describe, expect, it } from 'vitest';
import {
  buildApprovalDocument,
  importHeaderLine,
  parseImportKeyReply,
  assertImportAllowsPublish,
} from '../../src/promotionImport.js';
import {
  EXPORT_ENTRY_SOURCE_HEAD,
  TENANT_ENTRY_SOURCE_HEAD,
  exportParseCommand,
  exportParseDocument,
  tenantKeyReply,
  tenantParseImportHeader,
  tenantParsePromotionPayload,
  tenantParseRequest,
  tenantStatusLine,
} from '../support/hostRules.js';
import { DEMO_ID, KEY, NOW, PROMO, RECORD, SITE } from '../support/promotionWorld.js';

// The documents and lines the controller builds, through the parsing rules copied from the two
// host programs: the demo host's export_entry.py at EXPORT_ENTRY_SOURCE_HEAD (shared-infra#1660)
// and the tenant host's branchleft_tenant_entry.py at TENANT_ENTRY_SOURCE_HEAD (shared-infra#1661).

const ATTEMPT = '00000000-0000-4000-8000-000000000001';
const input = { demoSlot: 'demo-3', attemptId: ATTEMPT, recipient: KEY, now: NOW };

describe(`demo host rules (export_entry.py at ${EXPORT_ENTRY_SOURCE_HEAD.slice(0, 8)})`, () => {
  const document = (): string => JSON.stringify(buildApprovalDocument(RECORD, input));
  const command = { slot: 'demo-3', attempt: ATTEMPT };

  it('the document built from a store record (milliseconds in its times) is accepted', () => {
    expect(exportParseDocument(document(), command, { demoId: DEMO_ID }, NOW)).toMatchObject({
      ok: true,
    });
  });

  it('the document has the field `slug` and none of the old name', () => {
    const doc = JSON.parse(document()) as Record<string, string>;
    expect(doc['slug']).toBe('demo-3');
    expect(Object.keys(doc)).not.toContain('demo_slug');
  });

  it('every time in it is whole seconds', () => {
    const doc = JSON.parse(document()) as Record<string, string>;
    for (const name of ['consent_recorded_at', 'approved_at', 'expires_at']) {
      expect(doc[name]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
  });

  it('the command line is the one shape the host takes', () => {
    expect(exportParseCommand(`export-approved demo-3 ${ATTEMPT}`)).toEqual(command);
  });

  it('the window is at most 24 hours from the approval, and never past it', () => {
    const doc = JSON.parse(document()) as Record<string, string>;
    const span = Date.parse(doc['expires_at'] as string) - Date.parse(doc['approved_at'] as string);
    expect(span).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('the rules do refuse what they should (the copy is live)', () => {
    const doc = JSON.parse(document()) as Record<string, string>;
    const send = (changed: Record<string, unknown>) =>
      exportParseDocument(
        JSON.stringify({ ...doc, ...changed }),
        command,
        { demoId: DEMO_ID },
        NOW
      );
    expect(send({ approved_at: '2026-12-20T09:00:00.123Z' })).toMatchObject({ ok: false });
    expect(send({ demo_slug: 'demo-3' })).toMatchObject({ ok: false });
    expect(send({ slug: 'demo-4' })).toMatchObject({ ok: false, reason: 'wrong-demo' });
    expect(send({ promotion_id: 'short' })).toMatchObject({ ok: false });
  });
});

describe(`tenant host rules (branchleft_tenant_entry.py at ${TENANT_ENTRY_SOURCE_HEAD.slice(0, 8)})`, () => {
  it('the verbs the controller sends are known, with the slug it uses', () => {
    for (const verb of ['import-key', 'import-status', 'import']) {
      expect(tenantParseRequest(verb, SITE)).toMatchObject({ ok: true });
    }
  });

  it('the promotion id the controller uses is accepted by both hosts', () => {
    expect(tenantParsePromotionPayload({ promotion: PROMO }, 'import-publishing')).toMatchObject({
      ok: true,
    });
    expect(tenantParsePromotionPayload({ promotion: PROMO, slug: SITE })).toMatchObject({
      ok: false,
    });
  });

  it('the import header the controller builds is accepted', () => {
    const bytes = new TextEncoder().encode('BUNDLE-v1');
    const line = importHeaderLine({
      promotionId: PROMO,
      attempt: 'attempt-1',
      colour: 'a',
      demoOrigin: 'https://demo3.example.test',
      bytes,
    });
    expect(tenantParseImportHeader(line)).toMatchObject({ ok: true });
  });

  it('an origin the host would refuse is refused before it is sent', () => {
    const bytes = new TextEncoder().encode('BUNDLE-v1');
    expect(() =>
      importHeaderLine({
        promotionId: PROMO,
        attempt: 'attempt-1',
        colour: 'a',
        demoOrigin: 'https://demo3.example.test/',
        bytes,
      })
    ).toThrow(/demo_origin/);
  });

  it('import-key: the reply is the public key alone, and that is what the controller reads', () => {
    expect(tenantKeyReply(`${KEY}\n`)).toBe(KEY);
    expect(parseImportKeyReply(`${KEY}\n`)).toBe(KEY);
    expect(() => parseImportKeyReply(`slug=${SITE}\npublic=${KEY}\n`)).toThrow(/key-unreadable/);
  });

  it('import-status: `state=passed promotion=ID` on one line is read, and only for this promotion', () => {
    expect(() =>
      assertImportAllowsPublish(tenantStatusLine('passed', PROMO), { promotionId: PROMO })
    ).not.toThrow();
    expect(() =>
      assertImportAllowsPublish(tenantStatusLine('awaiting', PROMO), { promotionId: PROMO })
    ).toThrow(/import-awaiting/);
    expect(() =>
      assertImportAllowsPublish(tenantStatusLine('passed', 'another-promotion'), {
        promotionId: PROMO,
      })
    ).toThrow(/status-mismatch/);
    expect(() => assertImportAllowsPublish('state=none\n', { promotionId: PROMO })).toThrow(
      /import-none/
    );
    expect(() => assertImportAllowsPublish('garbled\n', { promotionId: PROMO })).toThrow(
      /status-unreadable/
    );
  });
});
