import { describe, expect, it } from 'vitest';
import { RECORD_PREFIX, readReleaseRecord } from '../../src/releaseRecord.js';
import { envelopeOf, makeSigner, recordFor } from './releaseRecordHelpers.js';

const NOW = new Date('2026-12-24T10:00:00Z');
const GOOD_AT = '2026-12-24T09:00:00Z';
const OBJECT_KEY = `${RECORD_PREFIX}v6.85.0-${'a'.repeat(64)}.json`;

/**
 * Each record below is signed correctly, so the reader gets past the signature and into the shape
 * checks. Every one of them must be refused, and never read as a release that may be moved to.
 */
describe('readReleaseRecord: a correctly signed record with a bad field is refused', () => {
  const signer = makeSigner();
  const good = recordFor('v6.85.0', GOOD_AT) as unknown as Record<string, unknown>;
  const refuse = (payload: Buffer | Record<string, unknown>) => {
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
    return readReleaseRecord(Buffer.from(envelopeOf(signer, bytes), 'utf8'), {
      trustedKeys: [signer.publicKey],
      objectKey: OBJECT_KEY,
      now: NOW,
    });
  };

  it('a payload that is not JSON, or not a JSON object, is bad-record', () => {
    expect(refuse(Buffer.from('not json', 'utf8'))).toEqual({ ok: false, reason: 'bad-record' });
    expect(refuse(Buffer.from('[]', 'utf8'))).toEqual({ ok: false, reason: 'bad-record' });
    expect(refuse(Buffer.from('null', 'utf8'))).toEqual({ ok: false, reason: 'bad-record' });
  });

  const cases: [string, Record<string, unknown>][] = [
    ['a missing key', (({ releaseNotesUrl: _drop, ...rest }) => rest)(good)],
    ['the wrong schema', { ...good, schema: 'release-record/v0' }],
    ['a version without its v', { ...good, ghostVersion: '6.85.0' }],
    ['images that are not an object', { ...good, images: 'sha256:' + 'a'.repeat(64) }],
    ['images with no entries', { ...good, images: {} }],
    [
      'a site digest that is not sha256 with 64 hex digits',
      { ...good, images: { 'ghost-tenant': 'sha256:xyz' } },
    ],
    ['a site digest that is not a string', { ...good, images: { 'ghost-tenant': 5 } }],
    [
      'a release-notes link that is not https',
      { ...good, releaseNotesUrl: 'http://example.invalid/n' },
    ],
    [
      'a release-notes link with a space in it',
      { ...good, releaseNotesUrl: 'https://example.invalid/a b' },
    ],
    ['an acceptance time in another shape', { ...good, acceptedAt: '2026-12-24 09:00:00' }],
    ['an acceptance time that is not a real date', { ...good, acceptedAt: '2026-02-30T09:00:00Z' }],
    [
      'an acceptance time with an impossible month',
      { ...good, acceptedAt: '2026-13-01T00:00:00Z' },
    ],
  ];
  for (const [name, record] of cases) {
    it(`refuses ${name} with bad-record`, () => {
      expect(refuse(record)).toEqual({ ok: false, reason: 'bad-record' });
    });
  }
});
