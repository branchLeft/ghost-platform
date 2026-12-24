import { describe, expect, it } from 'vitest';
import { recordObjectKey, readReleaseRecord } from '../../src/releaseRecord.js';
import { canonicalPayload, envelopeFor, recordOf, signer } from './helpers/releaseFixtures.js';

const keys = signer();
const pub = keys.keys.publicKey;
const priv = keys.keys.privateKey;
const KEY = recordObjectKey(recordOf());
const read = (bytes: Buffer | string, objectKey = KEY) =>
  readReleaseRecord(Buffer.from(bytes), { trustedKeys: [pub], objectKey });
const signedOver = (payload: Buffer) => envelopeFor(payload, priv, pub);
const reasonOf = (bytes: Buffer | string, objectKey?: string) => {
  const r = read(bytes, objectKey);
  return r.ok ? 'ok' : r.reason;
};

/** A payload that is well formed JSON with the given fields replaced, signed correctly. */
function withFields(patch: Record<string, unknown>, drop: string[] = []): Buffer {
  const base: Record<string, unknown> = { ...JSON.parse(canonicalPayload(recordOf()).toString()) };
  for (const key of drop) delete base[key];
  return Buffer.from(JSON.stringify({ ...base, ...patch }));
}

describe('release record reader refusals, one named reason each', () => {
  it('accepts a correctly signed record under its own name', () => {
    expect(reasonOf(keys.object(recordOf()).bytes)).toBe('ok');
  });

  it('refuses an object over the envelope size limit', () => {
    expect(reasonOf('x'.repeat(64 * 1024 + 1))).toBe('too-large');
  });

  it('refuses bytes that are not JSON', () => {
    expect(reasonOf('not json')).toBe('not-json');
  });

  it('refuses a JSON value that is not an object', () => {
    expect(reasonOf('[1,2]')).toBe('bad-envelope');
    expect(reasonOf('null')).toBe('bad-envelope');
  });

  it('refuses an envelope with missing or extra fields', () => {
    expect(reasonOf(JSON.stringify({ format: 'x' }))).toBe('bad-envelope');
    expect(
      reasonOf(JSON.stringify({ format: 'a', keyId: 'b', payload: 'c', signature: 'd', extra: 1 }))
    ).toBe('bad-envelope');
  });

  it('refuses an envelope whose fields are not strings', () => {
    expect(reasonOf(JSON.stringify({ format: 1, keyId: 'b', payload: 'c', signature: 'd' }))).toBe(
      'bad-envelope'
    );
  });

  it('refuses another envelope format', () => {
    const env = JSON.parse(signedOver(canonicalPayload(recordOf())));
    env.format = 'branchleft-release-record/v2';
    expect(reasonOf(JSON.stringify(env))).toBe('unknown-format');
  });

  it('refuses a key id that no trusted key has', () => {
    const env = JSON.parse(signedOver(canonicalPayload(recordOf())));
    env.keyId = 'f'.repeat(64);
    expect(reasonOf(JSON.stringify(env))).toBe('unknown-key');
  });

  it('refuses a payload or signature that is not canonical base64 of the right size', () => {
    const env = JSON.parse(signedOver(canonicalPayload(recordOf())));
    env.payload = '!!!';
    expect(reasonOf(JSON.stringify(env))).toBe('bad-encoding');
    const short = JSON.parse(signedOver(canonicalPayload(recordOf())));
    short.signature = Buffer.alloc(10).toString('base64');
    expect(reasonOf(JSON.stringify(short))).toBe('bad-encoding');
  });

  it('refuses a signature made over other bytes', () => {
    const env = JSON.parse(signedOver(canonicalPayload(recordOf())));
    const other = JSON.parse(signedOver(withFields({ ghostVersion: 'v6.67.0' })));
    env.signature = other.signature;
    expect(reasonOf(JSON.stringify(env))).toBe('bad-signature');
  });

  it('refuses a signed payload that is not JSON', () => {
    expect(reasonOf(signedOver(Buffer.from('not json')))).toBe('bad-record');
  });

  it('refuses a signed payload that is not a v1 record', () => {
    expect(reasonOf(signedOver(Buffer.from('[]')))).toBe('bad-record');
    expect(reasonOf(signedOver(withFields({}, ['acceptedAt'])))).toBe('bad-record');
    expect(reasonOf(signedOver(withFields({ schema: 'release-record/v2' })))).toBe('bad-record');
    expect(reasonOf(signedOver(withFields({ ghostVersion: 'latest' })))).toBe('bad-record');
  });

  it('refuses images that are not a plain map with a tenant digest', () => {
    const bad: Record<string, unknown>[] = [
      { images: 'x' },
      { images: {} },
      { images: { 'ghost-tenant': 'sha256:short' } },
      {
        images: {
          'Bad Name': `sha256:${'a'.repeat(64)}`,
          'ghost-tenant': `sha256:${'a'.repeat(64)}`,
        },
      },
      { images: { 'portal-apps': `sha256:${'a'.repeat(64)}` } },
      {
        images: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`n${i}`, `sha256:${'a'.repeat(64)}`])
        ),
      },
    ];
    for (const patch of bad) {
      expect(reasonOf(signedOver(withFields(patch)))).toBe('bad-record');
    }
  });

  it('refuses a release notes link that is not a plain https link', () => {
    const bad = [
      '',
      'http://notes.example.test/x',
      'https://u:p@notes.example.test/x',
      'https://notes.example.test/a b',
      'not a url',
      `https://notes.example.test/${'a'.repeat(2050)}`,
    ];
    for (const releaseNotesUrl of bad) {
      expect(reasonOf(signedOver(withFields({ releaseNotesUrl })))).toBe('bad-record');
    }
    expect(reasonOf(signedOver(withFields({ releaseNotesUrl: 5 })))).toBe('bad-record');
  });

  it('refuses an acceptedAt that is not a real UTC second', () => {
    for (const acceptedAt of [
      '2026-12-03T10:15:00',
      '2026-02-30T10:15:00Z',
      '2026-12-03 10:15:00Z',
    ]) {
      expect(reasonOf(signedOver(withFields({ acceptedAt })))).toBe('bad-record');
    }
  });

  it('refuses a payload that is not the canonical spelling of its record', () => {
    const reordered = Buffer.from(
      JSON.stringify({
        acceptedAt: '2026-12-03T10:15:00Z',
        ghostVersion: 'v6.66.0',
        images: {
          'ghost-tenant': `sha256:${'a'.repeat(64)}`,
          'portal-apps': `sha256:${'b'.repeat(64)}`,
        },
        releaseNotesUrl: 'https://notes.example.test/v6.66.0',
        schema: 'release-record/v1',
      })
    );
    expect(reasonOf(signedOver(reordered))).toBe('non-canonical');
  });

  it('refuses a record stored under a name that is not its own', () => {
    const object = keys.object(recordOf());
    expect(reasonOf(object.bytes, `release-records/v1/v9.9.9-${'c'.repeat(64)}.json`)).toBe(
      'wrong-name'
    );
  });
});
