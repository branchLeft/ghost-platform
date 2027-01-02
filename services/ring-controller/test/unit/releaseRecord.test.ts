import { sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ENVELOPE_FORMAT,
  FUTURE_TOLERANCE_MS,
  MAX_ENVELOPE_BYTES,
  encodePayload,
  keyIdOf,
  readReleaseRecord,
  recordObjectKey,
} from '../../src/releaseRecord.js';
import type { RecordRefusal } from '../../src/releaseRecord.js';
import { digestOf, makeSigner, recordFor } from './helpers/releaseRecords.js';
import type { Signer } from './helpers/releaseRecords.js';

const NOW = new Date('2027-01-02T12:00:00Z');
const DIGEST = digestOf('c');

/** The envelope for a raw payload string, signed by `signer` (or by a stranger when given). */
function envelopeOf(
  payload: string,
  signer: Signer,
  signedBy: Signer = signer,
  keyId?: string
): string {
  const bytes = Buffer.from(payload, 'utf8');
  const signed = Buffer.concat([
    Buffer.from(`${ENVELOPE_FORMAT}\n${bytes.length}\n`, 'utf8'),
    bytes,
  ]);
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    keyId: keyId ?? keyIdOf(signer.publicKey),
    payload: bytes.toString('base64'),
    signature: sign(null, signed, signedBy.privateKey).toString('base64'),
  });
}

const canonical = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    ...JSON.parse(encodePayload(recordFor('v1.4.0', DIGEST)).toString()),
    ...overrides,
  });

function read(
  body: string,
  signer: Signer,
  objectKey?: string,
  now = NOW
): ReturnType<typeof readReleaseRecord> {
  const key = objectKey ?? `release-records/v1/v1.4.0-${DIGEST.slice(7)}.json`;
  return readReleaseRecord(Buffer.from(body, 'utf8'), {
    trustedKeys: [signer.publicKey],
    objectKey: key,
    now,
  });
}

function refusalOf(body: string, signer: Signer, objectKey?: string): RecordRefusal | 'ok' {
  const result = read(body, signer, objectKey);
  return result.ok ? 'ok' : result.reason;
}

describe('the v1 release record reader', () => {
  it('reads a signed record and returns it, with its optional list of digests to go back to', () => {
    const signer = makeSigner();
    const goes = digestOf('d');
    const record = { ...recordFor('v1.4.0', DIGEST), goesBackTo: [goes] };
    const payload = encodePayload(record).toString();
    const result = read(envelopeOf(payload, signer), signer, recordObjectKey(record));
    expect(result).toEqual({ ok: true, record: expect.objectContaining({ goesBackTo: [goes] }) });
  });

  it('refuses a record whose key does not name it', () => {
    const signer = makeSigner();
    const payload = encodePayload(recordFor('v1.4.0', DIGEST)).toString();
    expect(refusalOf(envelopeOf(payload, signer), signer, 'release-records/v1/other.json')).toBe(
      'wrong-name'
    );
  });

  it('refuses bytes over the size limit, and anything that is not JSON', () => {
    const signer = makeSigner();
    expect(refusalOf('x'.repeat(MAX_ENVELOPE_BYTES + 1), signer)).toBe('too-large');
    expect(refusalOf('{not json', signer)).toBe('not-json');
  });

  it('refuses an envelope that is not exactly the four keys, or is not an object', () => {
    const signer = makeSigner();
    expect(refusalOf('[]', signer)).toBe('bad-envelope');
    expect(refusalOf(JSON.stringify({ format: 'x', keyId: 'y', payload: 'z' }), signer)).toBe(
      'bad-envelope'
    );
    expect(
      refusalOf(JSON.stringify({ format: 1, keyId: 'y', payload: 'z', signature: 'w' }), signer)
    ).toBe('bad-envelope');
  });

  it('refuses an unknown format, and a key id that is not trusted', () => {
    const signer = makeSigner();
    const payload = encodePayload(recordFor('v1.4.0', DIGEST)).toString();
    const wrongFormat = JSON.parse(envelopeOf(payload, signer)) as Record<string, string>;
    wrongFormat['format'] = 'other/v1';
    expect(refusalOf(JSON.stringify(wrongFormat), signer)).toBe('unknown-format');
    expect(refusalOf(envelopeOf(payload, signer, signer, 'f'.repeat(64)), signer)).toBe(
      'unknown-key'
    );
  });

  it('refuses bad base64, and a signature of the wrong length', () => {
    const signer = makeSigner();
    const payload = encodePayload(recordFor('v1.4.0', DIGEST)).toString();
    const badPayload = JSON.parse(envelopeOf(payload, signer)) as Record<string, string>;
    badPayload['payload'] = 'not base64!';
    expect(refusalOf(JSON.stringify(badPayload), signer)).toBe('bad-encoding');
    const shortSig = JSON.parse(envelopeOf(payload, signer)) as Record<string, string>;
    shortSig['signature'] = Buffer.from('short').toString('base64');
    expect(refusalOf(JSON.stringify(shortSig), signer)).toBe('bad-encoding');
  });

  it('refuses a signature by another key under a trusted key id', () => {
    const signer = makeSigner();
    const stranger = makeSigner();
    const payload = encodePayload(recordFor('v1.4.0', DIGEST)).toString();
    expect(refusalOf(envelopeOf(payload, signer, stranger), signer)).toBe('bad-signature');
  });

  it('refuses a payload that is not JSON, and one that is not a v1 record', () => {
    const signer = makeSigner();
    expect(refusalOf(envelopeOf('{bad', signer), signer)).toBe('bad-record');
    expect(refusalOf(envelopeOf('[1]', signer), signer)).toBe('bad-record');
    expect(refusalOf(envelopeOf(canonical({ extra: 1 }), signer), signer)).toBe('bad-record');
    const missing = JSON.parse(canonical()) as Record<string, unknown>;
    delete missing['releaseNotesUrl'];
    expect(refusalOf(envelopeOf(JSON.stringify(missing), signer), signer)).toBe('bad-record');
  });

  it('refuses each malformed field by its name', () => {
    const signer = makeSigner();
    const cases: Array<Record<string, unknown>> = [
      { schema: 'release-record/v2' },
      { ghostVersion: 'latest' },
      { images: {} },
      { images: 'x' },
      { images: { 'ghost-tenant': 'sha256:xyz' } },
      { releaseNotesUrl: 'http://notes.example.test/x' },
      { releaseNotesUrl: 'https://user@notes.example.test/x' },
      { acceptedAt: '2026-02-30T10:00:00Z' },
      { acceptedAt: '2026-12-20 10:00:00' },
      { goesBackTo: 'sha256:x' },
      { goesBackTo: ['not-a-digest'] },
    ];
    for (const override of cases) {
      expect(
        refusalOf(envelopeOf(canonical(override), signer), signer),
        JSON.stringify(override)
      ).toBe('bad-record');
    }
  });

  it('refuses a record that names an image other than the site image', () => {
    const signer = makeSigner();
    const foreign = canonical({ images: { 'ghost-tenant': DIGEST, other: DIGEST } });
    expect(refusalOf(envelopeOf(foreign, signer), signer)).toBe('foreign-image');
  });

  it('refuses a record dated further ahead than the tolerance, and accepts one just inside it', () => {
    const signer = makeSigner();
    const ahead = canonical({ acceptedAt: '2027-01-02T12:30:00Z' });
    expect(refusalOf(envelopeOf(ahead, signer), signer)).toBe('future-accepted-at');
    const inside = canonical({
      acceptedAt:
        new Date(NOW.getTime() + FUTURE_TOLERANCE_MS - 1000).toISOString().slice(0, 19) + 'Z',
    });
    expect(
      read(
        envelopeOf(inside, signer),
        signer,
        `release-records/v1/v1.4.0-${DIGEST.slice(7)}.json`,
        NOW
      ).ok
    ).toBe(true);
  });

  it("refuses a payload whose key order is not the writer's canonical spelling", () => {
    const signer = makeSigner();
    const reordered = JSON.stringify({
      releaseNotesUrl: 'https://notes.example.test/release',
      schema: 'release-record/v1',
      ghostVersion: 'v1.4.0',
      images: { 'ghost-tenant': DIGEST },
      acceptedAt: '2026-12-20T10:00:00Z',
    });
    expect(refusalOf(envelopeOf(reordered, signer), signer)).toBe('non-canonical');
  });

  it('names the public key by its id, so a trusted key is found and checked', () => {
    const signer = makeSigner();
    expect(keyIdOf(signer.publicKey)).toMatch(/^[0-9a-f]{64}$/);
  });
});
