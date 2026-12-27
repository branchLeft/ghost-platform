import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDsn } from '../../src/dsn.js';
import { signOutcomeMessageId, verifyOutcomeMessageId } from '../../src/outcomeId.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/dsn/${name}`, import.meta.url), 'utf8');

const PLAIN_ID = '<4cfbf575-9efc-4508-bc4f-e0f9314e4844.1@746e616e742d61.outcomes.invalid>';
const FULL_ID =
  '<4cfbf575-9efc-4508-bc4f-e0f9314e4844.1.0f3a9c2e71b84d56a0c3e9b2d7f41a68@746e616e742d61.outcomes.invalid>';
const MAC_KEY = 'signing-key-for-tests-0123456789abcdef';

describe('parseDsn on a MIME report', () => {
  it('reads the plain report: parts in order, original Message-ID from the third part', () => {
    const parsed = parseDsn(fixture('plain.eml'));
    expect(parsed).toMatchObject({
      originalMessageId: PLAIN_ID,
      recipients: ['reader@inbox.example'],
      action: 'failed',
      status: '5.1.1',
    });
    expect(parsed?.diagnostic).toContain('550 5.1.1');
  });

  it('reads a quoted-printable original whose Message-ID is split by a soft line break', () => {
    const parsed = parseDsn(fixture('qp-split-id.eml'));
    expect(parsed?.originalMessageId).toBe(FULL_ID);
    expect(parsed?.recipients).toEqual(['reader@inbox.example']);
  });

  it('reads a base64 original, with its part headers in the other order and the header name in lower case', () => {
    const parsed = parseDsn(fixture('base64-original.eml'));
    expect(parsed?.originalMessageId).toBe(FULL_ID);
    expect(parsed?.status).toBe('5.1.1');
  });

  it('gives an id made by signOutcomeMessageId, which verifies for the recipient after the report is read', () => {
    const key = { id: '4cfbf575-9efc-4508-bc4f-e0f9314e4844', drainCount: 1, targetId: 'spool-a' };
    const signed = signOutcomeMessageId(key, 'reader@inbox.example', MAC_KEY);
    const raw = fixture('plain.eml').replace(PLAIN_ID, signed);
    const parsed = parseDsn(raw);
    expect(parsed?.originalMessageId).toBe(signed);
    const verified = verifyOutcomeMessageId(parsed!.originalMessageId, parsed!.recipients, MAC_KEY);
    expect(verified).toEqual({ id: key.id, drainCount: 1, targetId: 'spool-a' });
  });

  it('returns null when the Message-ID appears only in the body of the original', () => {
    expect(parseDsn(fixture('body-only-id.eml'))).toBeNull();
  });

  it('returns null for a part with an unknown Content-Transfer-Encoding', () => {
    expect(parseDsn(fixture('unknown-encoding.eml'))).toBeNull();
  });

  it('returns null for a report cut off before its closing boundary', () => {
    expect(parseDsn(fixture('cut-off.eml'))).toBeNull();
  });
});
