import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ENVELOPE_FORMAT,
  MAX_ENVELOPE_BYTES,
  keyId,
  loadPublicKey,
  readReleaseRecord,
  signRecord,
} from '../src/envelope.ts';
import {
  RECORD,
  RECORD_KEY,
  TENANT_DIGEST,
  newKeyPair,
  parseEnvelope,
  payloadOf,
  render,
  signed,
  signedPayload,
  tamperPayload,
} from './helpers.ts';

const keys = newKeyPair();
const other = newKeyPair();

const read = (
  text: string,
  trusted = [keys.publicKey],
  objectKey: string | undefined = RECORD_KEY
) =>
  readReleaseRecord(text, {
    trustedKeys: trusted,
    ...(objectKey === undefined ? {} : { objectKey }),
  });

const reasonOf = (
  text: string,
  trusted = [keys.publicKey],
  objectKey: string | undefined = RECORD_KEY
): string => {
  const result = read(text, trusted, objectKey);
  return result.ok ? 'accepted' : result.reason;
};

describe('a signed record', () => {
  it('reads back exactly what was signed, with the key that signed it', () => {
    const result = read(signed(keys));
    expect(result).toEqual({ ok: true, record: RECORD, keyId: keyId(keys.publicKey) });
  });

  it('reads from bytes as from text', () => {
    expect(readReleaseRecord(Buffer.from(signed(keys)), { trustedKeys: [keys.publicKey] }).ok).toBe(
      true
    );
  });

  it('is accepted when any one of several trusted keys signed it (a rotation)', () => {
    expect(read(signed(other), [keys.publicKey, other.publicKey]).ok).toBe(true);
  });

  it('is signed the same way every time for the same record', () => {
    expect(signed(keys)).toBe(signed(keys));
  });

  it('is never signed when the record would be refused, or by a key that is not Ed25519', () => {
    expect(() => signRecord({ ...RECORD, ghostVersion: 'latest' }, keys.privateKey)).toThrow(
      /refusing to sign/
    );
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(() => signRecord(RECORD, rsa.privateKey)).toThrow(/Ed25519 private key/);
    expect(() => signRecord(RECORD, keys.publicKey)).toThrow(/Ed25519 private key/);
  });
});

describe('a record whose signature does not verify is refused', () => {
  it('refuses a payload changed after signing: one digest character flipped', () => {
    const tampered = tamperPayload(signed(keys), (p) =>
      p.replace(TENANT_DIGEST, `sha256:${'c'.repeat(64)}`)
    );
    expect(reasonOf(tampered)).toBe('bad-signature');
  });

  it('refuses a payload changed after signing: the Ghost version', () => {
    const tampered = tamperPayload(signed(keys), (p) => p.replace('v6.66.0', 'v6.67.0'));
    expect(reasonOf(tampered, [keys.publicKey], undefined)).toBe('bad-signature');
  });

  it('refuses a payload changed after signing: the release notes link', () => {
    const tampered = tamperPayload(signed(keys), (p) => p.replace('TryGhost', 'Evil'));
    expect(reasonOf(tampered, [keys.publicKey], undefined)).toBe('bad-signature');
  });

  it('refuses a payload with an image added', () => {
    const tampered = tamperPayload(signed(keys), (p) =>
      p.replace('"images":{', `"images":{"rogue":"sha256:${'d'.repeat(64)}",`)
    );
    expect(reasonOf(tampered, [keys.publicKey], undefined)).toBe('bad-signature');
  });

  it('refuses a signature with one bit flipped', () => {
    const envelope = parseEnvelope(signed(keys));
    const raw = Buffer.from(envelope.signature, 'base64');
    raw[0] = (raw[0] as number) ^ 1;
    expect(reasonOf(render({ ...envelope, signature: raw.toString('base64') }))).toBe(
      'bad-signature'
    );
  });

  it('refuses a record signed by a key that is not trusted, even when it names the trusted key', () => {
    const forged = parseEnvelope(signed(other));
    const claimed = render({ ...forged, keyId: keyId(keys.publicKey) });
    expect(reasonOf(claimed)).toBe('bad-signature');
  });

  it('refuses a record signed by a key that is not trusted, under its own name', () => {
    expect(reasonOf(signed(other))).toBe('unknown-key');
  });

  it('refuses everything when no key is trusted', () => {
    expect(reasonOf(signed(keys), [])).toBe('unknown-key');
  });

  it('refuses a signature made for the same bytes under another format label', () => {
    const envelope = parseEnvelope(signed(keys));
    expect(reasonOf(render({ ...envelope, format: 'branchleft-release-record/v2' }))).toBe(
      'unknown-format'
    );
  });

  it('refuses a signature moved onto other payload bytes of the same length', () => {
    const a = parseEnvelope(signed(keys));
    const b = parseEnvelope(signed(keys, { ...RECORD, acceptedAt: '2026-12-03T10:15:01Z' }));
    expect(reasonOf(render({ ...a, payload: b.payload }), [keys.publicKey], undefined)).toBe(
      'bad-signature'
    );
  });
});

describe('a record that verifies but is not what the writer would write', () => {
  it('refuses a payload in another spelling of the same record (extra whitespace)', () => {
    const payload = JSON.stringify(JSON.parse(payloadOf(signed(keys))), null, 2);
    expect(reasonOf(signedPayload(keys, payload))).toBe('non-canonical');
  });

  it('refuses a payload with a duplicate key', () => {
    const payload = payloadOf(signed(keys)).replace(
      '"schema":"release-record/v1"',
      '"schema":"release-record/v1","schema":"release-record/v1"'
    );
    expect(reasonOf(signedPayload(keys, payload))).toBe('non-canonical');
  });

  it('refuses a payload with a field it does not know', () => {
    const payload = payloadOf(signed(keys)).replace('{"schema"', '{"extra":true,"schema"');
    expect(reasonOf(signedPayload(keys, payload))).toBe('bad-record');
  });

  it('refuses a payload that is not JSON, and one that is not a record', () => {
    expect(reasonOf(signedPayload(keys, 'not json'))).toBe('bad-record');
    expect(reasonOf(signedPayload(keys, '[]'))).toBe('bad-record');
  });

  it('refuses a record signed correctly but found under another record’s name', () => {
    const elsewhere = `release-records/v1/v6.66.0-${'f'.repeat(64)}.json`;
    expect(reasonOf(signed(keys), [keys.publicKey], elsewhere)).toBe('wrong-name');
    expect(reasonOf(signed(keys), [keys.publicKey], 'release-records/v1/other.json')).toBe(
      'wrong-name'
    );
  });
});

describe('an object that is not a record at all', () => {
  it('refuses text that is not JSON', () => {
    expect(reasonOf('not json')).toBe('not-json');
    expect(reasonOf('')).toBe('not-json');
  });

  it('refuses JSON that is not an envelope', () => {
    expect(reasonOf('[]')).toBe('bad-envelope');
    expect(reasonOf('null')).toBe('bad-envelope');
    expect(reasonOf('"x"')).toBe('bad-envelope');
    expect(reasonOf('{}')).toBe('bad-envelope');
  });

  it('refuses an envelope with a field it does not know, or a field of the wrong type', () => {
    const envelope = parseEnvelope(signed(keys));
    expect(reasonOf(JSON.stringify({ ...envelope, extra: 1 }))).toBe('bad-envelope');
    expect(reasonOf(JSON.stringify({ ...envelope, payload: 1 }))).toBe('bad-envelope');
  });

  it('refuses base64 that is not canonical, so one signature has one spelling', () => {
    const envelope = parseEnvelope(signed(keys));
    expect(reasonOf(render({ ...envelope, signature: `${envelope.signature}\n` }))).toBe(
      'bad-encoding'
    );
    expect(reasonOf(render({ ...envelope, payload: `${envelope.payload} ` }))).toBe('bad-encoding');
    expect(reasonOf(render({ ...envelope, signature: Buffer.alloc(63).toString('base64') }))).toBe(
      'bad-encoding'
    );
  });

  it('refuses an object over the size limit without parsing it', () => {
    expect(reasonOf('x'.repeat(MAX_ENVELOPE_BYTES + 1))).toBe('too-large');
  });

  it('names the format it signs', () => {
    expect(parseEnvelope(signed(keys)).format).toBe(ENVELOPE_FORMAT);
  });
});

describe('loading a trusted key', () => {
  it('loads an Ed25519 public key', () => {
    const pem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(keyId(loadPublicKey(pem))).toBe(keyId(keys.publicKey));
  });

  it('refuses a private key where a public one is expected, so the secret is never the trust anchor', () => {
    const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(() => loadPublicKey(pem)).toThrow(/not a public key/);
  });

  it('refuses a public key that is not Ed25519', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => loadPublicKey(pem)).toThrow(/Ed25519/);
  });
});
