import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FUTURE_TOLERANCE_MS,
  MAX_ENVELOPE_BYTES,
  readReleaseRecord,
  recordObjectKey,
} from '../../src/releaseRecord.js';
import { envelopeOf, makeSigner, recordFor, signedRecord } from './releaseRecordHelpers.js';

const NOW = new Date('2026-12-24T10:00:00Z');
const GOOD_AT = '2026-12-24T09:00:00Z';

describe('readReleaseRecord', () => {
  const signer = makeSigner();
  const record = recordFor('v6.85.0', GOOD_AT);
  const { key, bytes } = signedRecord(signer, record);
  const read = (input: Buffer | string, objectKey = key) =>
    readReleaseRecord(Buffer.from(input), { trustedKeys: [signer.publicKey], objectKey, now: NOW });

  it('accepts a correctly signed record under its own name', () => {
    const result = read(bytes);
    expect(result).toEqual({ ok: true, record });
  });

  it('refuses a wrong signature with bad-signature', () => {
    const payload = Buffer.from(JSON.stringify(record));
    const other = makeSigner();
    const forged = envelopeOf(signer, payload, {
      signature: Buffer.alloc(64, 1),
    });
    expect(read(forged)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(read(envelopeOf(other, payload))).toEqual({ ok: false, reason: 'unknown-key' });
  });

  it('refuses a record signed under the right key but with altered bytes', () => {
    const envelope = JSON.parse(bytes.toString('utf8')) as { payload: string; signature: string };
    const changed = Buffer.from(envelope.payload, 'base64')
      .toString('utf8')
      .replace('v6.85.0', 'v6.86.0');
    const tampered = envelopeOf(signer, Buffer.from(changed, 'utf8'), {
      signature: Buffer.from(envelope.signature, 'base64'),
    });
    expect(read(tampered)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('refuses an unknown field with bad-record', () => {
    const extra = { ...record, extra: 'x' };
    const { bytes: b } = {
      bytes: Buffer.from(envelopeOf(signer, Buffer.from(JSON.stringify(extra)))),
    };
    expect(read(b)).toEqual({ ok: false, reason: 'bad-record' });
  });

  it('refuses an acceptedAt more than ten minutes ahead with future-accepted-at', () => {
    const soon =
      new Date(NOW.getTime() + FUTURE_TOLERANCE_MS - 1000).toISOString().slice(0, 19) + 'Z';
    const far =
      new Date(NOW.getTime() + FUTURE_TOLERANCE_MS + 60_000).toISOString().slice(0, 19) + 'Z';
    const ok = signedRecord(signer, recordFor('v6.85.0', soon));
    expect(
      readReleaseRecord(ok.bytes, { trustedKeys: [signer.publicKey], objectKey: ok.key, now: NOW })
        .ok
    ).toBe(true);
    const future = signedRecord(signer, recordFor('v6.85.0', far));
    expect(
      readReleaseRecord(future.bytes, {
        trustedKeys: [signer.publicKey],
        objectKey: future.key,
        now: NOW,
      })
    ).toEqual({ ok: false, reason: 'future-accepted-at' });
  });

  it('refuses an image name that is not the site image with foreign-image', () => {
    const foreign = {
      ...record,
      images: { ...record.images, 'other-image': `sha256:${'b'.repeat(64)}` },
    };
    const payload = Buffer.from(JSON.stringify(foreign));
    expect(read(envelopeOf(signer, payload))).toEqual({ ok: false, reason: 'foreign-image' });
  });

  it('refuses a record stored under another name with wrong-name', () => {
    expect(read(bytes, `release-records/v1/v9.9.9-${'c'.repeat(64)}.json`)).toEqual({
      ok: false,
      reason: 'wrong-name',
    });
  });

  it('refuses a payload that is signed but not in canonical spelling', () => {
    const reordered = Buffer.from(
      `{"ghostVersion":"v6.85.0","schema":"release-record/v1","images":{"ghost-tenant":"sha256:${'a'.repeat(64)}"},"releaseNotesUrl":"https://example.invalid/notes","acceptedAt":"${GOOD_AT}"}`
    );
    expect(read(envelopeOf(signer, reordered))).toEqual({ ok: false, reason: 'non-canonical' });
  });

  it('refuses envelopes that are not JSON, not an envelope, another format, or badly encoded', () => {
    expect(read('not json')).toEqual({ ok: false, reason: 'not-json' });
    expect(read('[]')).toEqual({ ok: false, reason: 'bad-envelope' });
    expect(read(envelopeOf(signer, Buffer.from('{}'), { format: 'other/v1' }))).toEqual({
      ok: false,
      reason: 'unknown-format',
    });
    expect(read(JSON.stringify({ format: 'x', keyId: 1, payload: 'a', signature: 'b' }))).toEqual({
      ok: false,
      reason: 'bad-envelope',
    });
    const badBase64 = JSON.stringify({
      format: 'branchleft-release-record/v1',
      keyId: 'k',
      payload: 'not base64!',
      signature: 'AA==',
    });
    expect(read(badBase64)).toEqual({ ok: false, reason: 'unknown-key' });
  });

  it('refuses an object over the size limit before parsing it', () => {
    expect(read(Buffer.alloc(MAX_ENVELOPE_BYTES + 1, 0x20))).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('names the object key the record belongs under', () => {
    expect(recordObjectKey(record)).toBe(key);
  });

  it('refuses a record signed by a key that is not trusted', () => {
    const other = generateKeyPairSync('ed25519').publicKey;
    expect(readReleaseRecord(bytes, { trustedKeys: [other], objectKey: key, now: NOW })).toEqual({
      ok: false,
      reason: 'unknown-key',
    });
  });
});

describe('readReleaseRecord: goesBackTo, the digests a release may be gone back to', () => {
  const signer = makeSigner();
  const D0 = `sha256:${'0'.repeat(64)}`;
  const D1 = `sha256:${'1'.repeat(64)}`;
  const base = recordFor('v6.85.0', GOOD_AT);
  const read = (input: Buffer | string, objectKey: string) =>
    readReleaseRecord(Buffer.from(input), { trustedKeys: [signer.publicKey], objectKey, now: NOW });

  it('a record with no goesBackTo is read without one: no way back is named', () => {
    const { key, bytes } = signedRecord(signer, base);
    const result = read(bytes, key);
    expect(result).toEqual({ ok: true, record: base });
    expect(result.ok && result.record.goesBackTo).toBeUndefined();
  });

  it('an empty goesBackTo is read as an empty list', () => {
    const record = { ...base, goesBackTo: [] };
    const { key, bytes } = signedRecord(signer, record);
    expect(read(bytes, key)).toEqual({ ok: true, record });
  });

  it('a goesBackTo list of proven digests is read as given', () => {
    const record = { ...base, goesBackTo: [D0, D1] };
    const { key, bytes } = signedRecord(signer, record);
    expect(read(bytes, key)).toEqual({ ok: true, record });
  });

  it('a malformed goesBackTo refuses the record with bad-record', () => {
    for (const bad of ['sha256:nope', 'D0', { 0: D0 }, [D0, 7], [`sha256:${'A'.repeat(64)}`]]) {
      const payload = Buffer.from(JSON.stringify({ ...base, goesBackTo: bad }), 'utf8');
      const { key } = signedRecord(signer, base);
      expect(read(envelopeOf(signer, payload), key), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: 'bad-record',
      });
    }
  });

  it('the signature covers goesBackTo: a list changed under the old signature is refused', () => {
    const record = { ...base, goesBackTo: [D0] };
    const { key, bytes } = signedRecord(signer, record);
    const envelope = JSON.parse(bytes.toString('utf8')) as { payload: string; signature: string };
    const changed = Buffer.from(envelope.payload, 'base64').toString('utf8').replace(D0, D1);
    const tampered = envelopeOf(signer, Buffer.from(changed, 'utf8'), {
      signature: Buffer.from(envelope.signature, 'base64'),
    });
    expect(read(tampered, key)).toEqual({ ok: false, reason: 'bad-signature' });
  });
});
